// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";

import {BetTypes} from "../src/libraries/BetTypes.sol";
import {IOpenBetCore} from "../src/interfaces/IOpenBetCore.sol";
import {IOpenBetPool} from "../src/interfaces/IOpenBetPool.sol";
import {IOptimisticBondResolver} from "../src/interfaces/IOptimisticBondResolver.sol";
import {OpenBetCore} from "../src/OpenBetCore.sol";
import {OpenBetPool} from "../src/OpenBetPool.sol";
import {OptimisticBondResolver} from "../src/resolvers/OptimisticBondResolver.sol";
import {MockERC20} from "./mocks/MockERC20.sol";
import {MockERC1271Wallet} from "./mocks/MockERC1271Wallet.sol";
import {MockFeeOnTransferERC20} from "./mocks/MockFeeOnTransferERC20.sol";
import {MockResolver} from "./mocks/MockResolver.sol";

contract MaliciousFlippableCore {
    BetTypes.Bet internal _bet;
    bool public revertOnRead;

    function configureBet(BetTypes.Bet memory bet_) external {
        _bet = bet_;
    }

    function setStatus(BetTypes.BetStatus status_) external {
        _bet.status = status_;
    }

    function setRevertOnRead(bool shouldRevert) external {
        revertOnRead = shouldRevert;
    }

    function getBet(uint256) external view returns (BetTypes.Bet memory) {
        require(!revertOnRead, "FAKE_CORE_REVERT");
        return _bet;
    }

    function hasStake(uint256, address) external pure returns (bool) {
        return false;
    }
}

contract OptimisticBondResolverTest is Test {
    bytes32 internal constant EIP712_DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 internal constant ARBITRATE_DISPUTE_TYPEHASH =
        keccak256("ArbitrateDispute(address core,uint256 marketId,uint8 rulingOutcome,bool refundBothBonds)");

    uint256 internal constant PK_MAKER = 0x4001;
    uint256 internal constant PK_TAKER = 0x4002;
    uint256 internal constant PK_PROPOSER = 0x4010;
    uint256 internal constant PK_CHALLENGER = 0x4011;
    uint256 internal constant PK_W1 = 0x4101;
    uint256 internal constant PK_W2 = 0x4102;
    uint256 internal constant PK_W3 = 0x4103;
    uint256 internal constant PK_WALLET_OWNER = 0x4104;
    uint256 internal constant PK_ATTACKER = 0x6001;

    uint256 internal constant BOND_AMOUNT = 10 ether;
    uint64 internal constant CHALLENGE_WINDOW = 1 hours;
    uint64 internal constant SETTLEMENT_BUFFER = 1 hours;

    address internal maker;
    address internal taker;
    address internal proposer;
    address internal challenger;
    address internal w1;
    address internal w2;
    address internal w3;
    address internal attacker;
    address internal recipient;
    address[] internal bettors;

    uint64 internal acceptDeadline;
    uint64 internal bettingCloseTime;
    uint64 internal expiry;
    uint64 internal resolveDeadline;

    MockERC20 internal token;
    OptimisticBondResolver internal resolver;
    OpenBetCore internal core;
    OpenBetPool internal pool;

    function setUp() public {
        vm.warp(1_000_000);

        resolver = new OptimisticBondResolver(address(0));
        token = new MockERC20("Test Token", "TST");
        core = new OpenBetCore(address(0), address(token), address(0), address(0));
        pool = new OpenBetPool(address(0), address(token), address(0), address(0));

        maker = vm.addr(PK_MAKER);
        taker = vm.addr(PK_TAKER);
        proposer = vm.addr(PK_PROPOSER);
        challenger = vm.addr(PK_CHALLENGER);
        w1 = vm.addr(PK_W1);
        w2 = vm.addr(PK_W2);
        w3 = vm.addr(PK_W3);
        attacker = vm.addr(PK_ATTACKER);
        recipient = makeAddr("recipient");

        bettors.push(makeAddr("bettor1"));
        bettors.push(makeAddr("bettor2"));
        bettors.push(makeAddr("bettor3"));

        _fundAndApprove(maker);
        _fundAndApprove(taker);
        _fundAndApprove(proposer);
        _fundAndApprove(challenger);
        _fundAndApprove(w1);
        _fundAndApprove(w2);
        _fundAndApprove(w3);
        _fundAndApprove(attacker);
        for (uint256 i = 0; i < bettors.length; ++i) {
            _fundAndApprove(bettors[i]);
        }

        uint64 nowTs = uint64(block.timestamp);
        acceptDeadline = nowTs + 100;
        bettingCloseTime = nowTs + 100;
        expiry = nowTs + 1000;
        resolveDeadline = expiry + CHALLENGE_WINDOW + SETTLEMENT_BUFFER + 100;
    }

    // -------------------------------------------------------------------------
    // EIP-712 and config validation
    // -------------------------------------------------------------------------

    function test_DomainSeparatorAndHashArbitrateDisputeMatchManualEip712() public view {
        assertEq(resolver.MIN_CHALLENGE_WINDOW(), 1 hours);
        assertEq(resolver.MIN_SETTLEMENT_BUFFER(), 1 hours);
        assertEq(resolver.MARKET_KIND_CORE(), 1);
        assertEq(resolver.MARKET_KIND_POOL(), 2);
        assertEq(resolver.MARKET_KIND_ORDER(), 3);
        assertEq(resolver.ARBITRATE_DISPUTE_TYPEHASH(), ARBITRATE_DISPUTE_TYPEHASH);

        bytes32 expectedDomain = keccak256(
            abi.encode(
                EIP712_DOMAIN_TYPEHASH,
                keccak256(bytes("OpenBetOptimisticBondResolver")),
                keccak256(bytes("1")),
                block.chainid,
                address(resolver)
            )
        );
        assertEq(resolver.DOMAIN_SEPARATOR(), expectedDomain);

        bytes32 structHash =
            keccak256(abi.encode(ARBITRATE_DISPUTE_TYPEHASH, address(core), uint256(7), uint8(2), true));
        bytes32 expectedDigest = keccak256(abi.encodePacked("\x19\x01", expectedDomain, structHash));
        assertEq(resolver.hashArbitrateDispute(address(core), 7, 2, true), expectedDigest);

        bytes32 poolDigest = resolver.hashArbitrateDispute(address(pool), 7, 2, true);
        assertTrue(poolDigest != expectedDigest);
        assertEq(resolver.computeProposalKey(address(core), 7), keccak256(abi.encode(address(core), uint256(7))));
    }

    function test_ValidateConfigValidAndRejections() public {
        bytes memory valid = abi.encode(_defaultConfig());
        resolver.validateConfig(2, expiry, resolveDeadline, valid);
        resolver.validateConfig(3, expiry, resolveDeadline, valid);

        IOptimisticBondResolver.OptimisticConfig memory cfg = _defaultConfig();
        cfg.bondAmount = 0;
        vm.expectRevert(IOptimisticBondResolver.InvalidBondAmount.selector);
        resolver.validateConfig(2, expiry, resolveDeadline, abi.encode(cfg));
        cfg.bondAmount = uint256(type(uint128).max) + 1;
        vm.expectRevert(IOptimisticBondResolver.InvalidBondAmount.selector);
        resolver.validateConfig(2, expiry, resolveDeadline, abi.encode(cfg));
        cfg.bondAmount = type(uint128).max;
        resolver.validateConfig(2, expiry, resolveDeadline, abi.encode(cfg));

        cfg = _defaultConfig();
        cfg.challengeWindow = uint64(1 hours - 1);
        vm.expectRevert(IOptimisticBondResolver.InvalidChallengeWindow.selector);
        resolver.validateConfig(2, expiry, resolveDeadline, abi.encode(cfg));
        cfg.challengeWindow = 0;
        vm.expectRevert(IOptimisticBondResolver.InvalidChallengeWindow.selector);
        resolver.validateConfig(2, expiry, resolveDeadline, abi.encode(cfg));

        cfg = _defaultConfig();
        cfg.settlementBuffer = uint64(1 hours - 1);
        vm.expectRevert(IOptimisticBondResolver.InvalidSettlementBuffer.selector);
        resolver.validateConfig(2, expiry, resolveDeadline, abi.encode(cfg));
        cfg.settlementBuffer = 0;
        vm.expectRevert(IOptimisticBondResolver.InvalidSettlementBuffer.selector);
        resolver.validateConfig(2, expiry, resolveDeadline, abi.encode(cfg));

        uint64 tightResolveDeadline = expiry + CHALLENGE_WINDOW + SETTLEMENT_BUFFER;
        cfg = _defaultConfig();
        resolver.validateConfig(2, expiry, tightResolveDeadline, abi.encode(cfg));
        vm.expectRevert(IOptimisticBondResolver.InvalidSettlementBuffer.selector);
        resolver.validateConfig(2, expiry, tightResolveDeadline - 1, abi.encode(cfg));

        cfg = _defaultConfig();
        cfg.arbiters = new address[](0);
        vm.expectRevert(IOptimisticBondResolver.InvalidArbiterList.selector);
        resolver.validateConfig(2, expiry, resolveDeadline, abi.encode(cfg));

        address[] memory tooMany = new address[](33);
        for (uint256 i = 0; i < 33; ++i) {
            tooMany[i] = address(uint160(0x10000 + i));
        }
        cfg.arbiters = tooMany;
        vm.expectRevert(IOptimisticBondResolver.InvalidArbiterList.selector);
        resolver.validateConfig(2, expiry, resolveDeadline, abi.encode(cfg));

        cfg = _defaultConfig();
        cfg.arbiters[1] = address(0);
        vm.expectRevert(IOptimisticBondResolver.InvalidArbiterList.selector);
        resolver.validateConfig(2, expiry, resolveDeadline, abi.encode(cfg));

        cfg = _defaultConfig();
        cfg.arbiters[2] = cfg.arbiters[0];
        vm.expectRevert(IOptimisticBondResolver.InvalidArbiterList.selector);
        resolver.validateConfig(2, expiry, resolveDeadline, abi.encode(cfg));

        cfg = _defaultConfig();
        cfg.arbiterThreshold = 0;
        vm.expectRevert(IOptimisticBondResolver.InvalidArbiterThreshold.selector);
        resolver.validateConfig(2, expiry, resolveDeadline, abi.encode(cfg));

        cfg = _defaultConfig();
        cfg.arbiterThreshold = 4;
        vm.expectRevert(IOptimisticBondResolver.InvalidArbiterThreshold.selector);
        resolver.validateConfig(2, expiry, resolveDeadline, abi.encode(cfg));

        cfg = _defaultConfig();
        cfg.arbiterThreshold = 3;
        resolver.validateConfig(2, expiry, resolveDeadline, abi.encode(cfg));
    }

    function test_CreateMarketRejectsInvalidConfig() public {
        IOptimisticBondResolver.OptimisticConfig memory cfg = _defaultConfig();
        cfg.bondAmount = 0;
        bytes memory badData = abi.encode(cfg);

        uint64 nowTs = uint64(block.timestamp);
        vm.prank(maker);
        vm.expectRevert(IOptimisticBondResolver.InvalidBondAmount.selector);
        core.createBet(
            IOpenBetCore.CreateBetParams({
                taker: taker,
                token: address(token),
                resolver: address(resolver),
                makerStake: 1 ether,
                takerStake: 2 ether,
                acceptDeadline: nowTs + 100,
                expiry: nowTs + 1000,
                resolveDeadline: nowTs + 10_000,
                termsHash: keccak256("bad-core"),
                resolverData: badData
            })
        );

        vm.prank(maker);
        vm.expectRevert(IOptimisticBondResolver.InvalidBondAmount.selector);
        pool.createPool(
            IOpenBetPool.CreatePoolParams({
                token: address(token),
                resolver: address(resolver),
                gateSigner: address(0),
                bettingCloseTime: nowTs + 100,
                expiry: nowTs + 1000,
                resolveDeadline: nowTs + 10_000,
                numOutcomes: 3,
                maxStakePerUser: 0,
                termsHash: keccak256("bad-pool"),
                resolverData: badData
            })
        );
    }

    // -------------------------------------------------------------------------
    // Unchallenged proposal lifecycles
    // -------------------------------------------------------------------------

    function test_UnchallengedCoreLifecycleAndCustomRecipientClaim() public {
        bytes memory data = abi.encode(_defaultConfig());
        uint256 betId = _createLockedCoreBet(data);
        BetTypes.Bet memory betBefore = core.getBet(betId);

        uint256 proposerBalBefore = token.balanceOf(proposer);
        uint256 resolverBalBefore = token.balanceOf(address(resolver));

        vm.prank(proposer);
        resolver.proposeOutcome(address(core), 1, betId, 1);

        IOptimisticBondResolver.Proposal memory p = resolver.getProposal(address(core), betId);
        assertEq(uint8(p.status), uint8(IOptimisticBondResolver.ProposalStatus.PROPOSED));
        assertEq(p.marketKind, 1);
        assertEq(p.proposedOutcome, 1);
        assertEq(p.finalOutcome, 0);
        assertEq(p.token, address(token));
        assertEq(p.proposer, proposer);
        assertEq(p.challenger, address(0));
        assertEq(p.bondAmount, BOND_AMOUNT);
        assertEq(p.observationStart, betBefore.lockedAt);
        assertEq(p.proposedAt, block.timestamp);
        assertEq(p.challengeDeadline, block.timestamp + CHALLENGE_WINDOW);
        assertEq(p.resolveDeadline, betBefore.resolveDeadline);
        assertEq(token.balanceOf(proposer), proposerBalBefore - BOND_AMOUNT);
        assertEq(token.balanceOf(address(resolver)), resolverBalBefore + BOND_AMOUNT);

        // Within challenge window: no claimable bond and no resolution.
        assertEq(resolver.previewClaimableBond(address(core), betId, proposer), 0);
        vm.prank(proposer);
        vm.expectRevert(IOptimisticBondResolver.NothingToClaim.selector);
        resolver.claimBond(address(core), betId, recipient);
        vm.expectRevert(IOptimisticBondResolver.ChallengeWindowActive.selector);
        core.resolve(betId, "");

        vm.warp(p.challengeDeadline);
        vm.expectRevert(IOptimisticBondResolver.ChallengeWindowActive.selector);
        core.resolve(betId, "");
        assertEq(resolver.previewClaimableBond(address(core), betId, proposer), 0);

        vm.warp(uint256(p.challengeDeadline) + 1);
        assertEq(resolver.previewClaimableBond(address(core), betId, proposer), BOND_AMOUNT);
        core.resolve(betId, "");

        BetTypes.Bet memory betAfter = core.getBet(betId);
        assertEq(uint8(betAfter.status), uint8(BetTypes.BetStatus.RESOLVED));
        assertEq(betAfter.finalOutcome, 1);

        uint256 recipientBefore = token.balanceOf(recipient);
        vm.prank(proposer);
        uint256 payout = resolver.claimBond(address(core), betId, recipient);
        assertEq(payout, BOND_AMOUNT);
        assertEq(token.balanceOf(recipient) - recipientBefore, BOND_AMOUNT);
        assertEq(token.balanceOf(address(resolver)), 0);
        assertTrue(resolver.getProposal(address(core), betId).proposerClaimed);
        assertEq(resolver.previewClaimableBond(address(core), betId, proposer), 0);

        vm.prank(proposer);
        vm.expectRevert(IOptimisticBondResolver.AlreadyClaimed.selector);
        resolver.claimBond(address(core), betId, recipient);

        vm.prank(challenger);
        vm.expectRevert(IOptimisticBondResolver.NothingToClaim.selector);
        resolver.claimBond(address(core), betId, recipient);
    }

    function test_UnchallengedPoolLifecycleThreeOutcomes() public {
        bytes memory data = abi.encode(_defaultConfig());
        uint256 poolId = _createPool(data, 3, 3);
        BetTypes.Pool memory poolBefore = pool.getPool(poolId);
        assertEq(poolBefore.activeOutcomesCount, 3);

        vm.prank(proposer);
        vm.expectRevert(IOptimisticBondResolver.BettingNotClosed.selector);
        resolver.proposeOutcome(address(pool), 2, poolId, 2);

        vm.warp(poolBefore.bettingCloseTime);
        vm.prank(proposer);
        resolver.proposeOutcome(address(pool), 2, poolId, 2);

        IOptimisticBondResolver.Proposal memory p = resolver.getProposal(address(pool), poolId);
        assertEq(uint8(p.status), uint8(IOptimisticBondResolver.ProposalStatus.PROPOSED));
        assertEq(p.marketKind, 2);
        assertEq(p.proposedOutcome, 2);
        assertEq(p.observationStart, poolBefore.bettingCloseTime);
        assertEq(p.resolveDeadline, poolBefore.resolveDeadline);

        vm.warp(uint256(p.challengeDeadline) + 1);
        pool.resolve(poolId, "");

        BetTypes.Pool memory poolAfter = pool.getPool(poolId);
        assertEq(uint8(poolAfter.status), uint8(BetTypes.PoolStatus.RESOLVED));
        assertEq(poolAfter.finalOutcome, 2);

        uint256 recipientBefore = token.balanceOf(recipient);
        vm.prank(proposer);
        uint256 payout = resolver.claimBond(address(pool), poolId, recipient);
        assertEq(payout, BOND_AMOUNT);
        assertEq(token.balanceOf(recipient) - recipientBefore, BOND_AMOUNT);
        assertEq(token.balanceOf(address(resolver)), 0);
    }

    // -------------------------------------------------------------------------
    // Proposal / challenge rejections
    // -------------------------------------------------------------------------

    function test_RejectsPreLockPreCloseAndUnmatchedMarkets() public {
        bytes memory data = abi.encode(_defaultConfig());

        vm.prank(maker);
        uint256 openBetId = core.createBet(
            IOpenBetCore.CreateBetParams({
                taker: taker,
                token: address(token),
                resolver: address(resolver),
                makerStake: 1 ether,
                takerStake: 2 ether,
                acceptDeadline: acceptDeadline,
                expiry: expiry,
                resolveDeadline: resolveDeadline,
                termsHash: keccak256("open"),
                resolverData: data
            })
        );

        vm.prank(proposer);
        vm.expectRevert(IOptimisticBondResolver.MarketNotOpenForProposal.selector);
        resolver.proposeOutcome(address(core), 1, openBetId, 1);

        vm.prank(maker);
        core.cancelBet(openBetId, maker);
        vm.prank(proposer);
        vm.expectRevert(IOptimisticBondResolver.MarketNotOpenForProposal.selector);
        resolver.proposeOutcome(address(core), 1, openBetId, 1);

        uint256 poolId = _createPool(data, 3, 3);
        vm.prank(proposer);
        vm.expectRevert(IOptimisticBondResolver.BettingNotClosed.selector);
        resolver.proposeOutcome(address(pool), 2, poolId, 1);

        uint256 singlePoolId = _createPool(data, 3, 1);
        BetTypes.Pool memory singlePool = pool.getPool(singlePoolId);
        vm.warp(singlePool.bettingCloseTime);
        vm.prank(proposer);
        vm.expectRevert(IOptimisticBondResolver.PoolUnmatched.selector);
        resolver.proposeOutcome(address(pool), 2, singlePoolId, 1);

        uint256 emptyPoolId = _createPool(data, 2, 0);
        BetTypes.Pool memory emptyPool = pool.getPool(emptyPoolId);
        vm.warp(emptyPool.bettingCloseTime);
        vm.prank(proposer);
        vm.expectRevert(IOptimisticBondResolver.PoolUnmatched.selector);
        resolver.proposeOutcome(address(pool), 2, emptyPoolId, 1);

        pool.voidUnmatchedPool(emptyPoolId);
        vm.prank(proposer);
        vm.expectRevert(IOptimisticBondResolver.MarketNotOpenForProposal.selector);
        resolver.proposeOutcome(address(pool), 2, emptyPoolId, 1);
    }

    function test_AllowEarlyProposeFalseRequiresExpiry() public {
        IOptimisticBondResolver.OptimisticConfig memory cfg = _defaultConfig();
        cfg.allowEarlyPropose = false;
        bytes memory data = abi.encode(cfg);

        uint256 betId = _createLockedCoreBet(data);
        BetTypes.Bet memory bet = core.getBet(betId);

        vm.warp(uint256(bet.lockedAt) + 1);
        vm.prank(proposer);
        vm.expectRevert(IOptimisticBondResolver.EarlyProposeNotAllowed.selector);
        resolver.proposeOutcome(address(core), 1, betId, 1);

        vm.warp(bet.expiry);
        vm.prank(proposer);
        resolver.proposeOutcome(address(core), 1, betId, 1);
        assertEq(resolver.getProposal(address(core), betId).proposedAt, bet.expiry);

        uint256 poolId = _createPool(data, 3, 3);
        BetTypes.Pool memory p = pool.getPool(poolId);

        vm.warp(p.bettingCloseTime);
        vm.prank(proposer);
        vm.expectRevert(IOptimisticBondResolver.EarlyProposeNotAllowed.selector);
        resolver.proposeOutcome(address(pool), 2, poolId, 1);

        vm.warp(p.expiry);
        vm.prank(proposer);
        resolver.proposeOutcome(address(pool), 2, poolId, 1);
    }

    function test_ProposalWindowBoundaryAndOffByOne() public {
        bytes memory data = abi.encode(_defaultConfig());

        uint256 betId = _createLockedCoreBet(data);
        BetTypes.Bet memory bet = core.getBet(betId);
        uint256 latestProposalTime =
            uint256(bet.resolveDeadline) - uint256(CHALLENGE_WINDOW) - uint256(SETTLEMENT_BUFFER);

        vm.warp(latestProposalTime + 1);
        vm.prank(proposer);
        vm.expectRevert(IOptimisticBondResolver.ProposalWindowClosed.selector);
        resolver.proposeOutcome(address(core), 1, betId, 1);

        // Exact latest proposal timestamp leaves a full settlement buffer.
        uint256 betId2 = _createLockedCoreBet(data);
        BetTypes.Bet memory bet2 = core.getBet(betId2);
        uint256 latest2 = uint256(bet2.resolveDeadline) - uint256(CHALLENGE_WINDOW) - uint256(SETTLEMENT_BUFFER);

        vm.warp(latest2);
        vm.prank(proposer);
        resolver.proposeOutcome(address(core), 1, betId2, 1);

        IOptimisticBondResolver.Proposal memory p2 = resolver.getProposal(address(core), betId2);
        assertEq(uint256(p2.challengeDeadline), latest2 + uint256(CHALLENGE_WINDOW));
        assertEq(uint256(p2.resolveDeadline) - uint256(p2.challengeDeadline), SETTLEMENT_BUFFER);

        vm.warp(p2.resolveDeadline);
        core.resolve(betId2, "");
        assertEq(core.getBet(betId2).finalOutcome, 1);

        // A challenged proposal at the latest legal timestamp can be arbitrated at resolveDeadline.
        uint256 betId3 = _createLockedCoreBet(data);
        BetTypes.Bet memory bet3 = core.getBet(betId3);
        uint256 latest3 = uint256(bet3.resolveDeadline) - uint256(CHALLENGE_WINDOW) - uint256(SETTLEMENT_BUFFER);

        vm.warp(latest3);
        vm.prank(proposer);
        resolver.proposeOutcome(address(core), 1, betId3, 1);
        vm.prank(challenger);
        resolver.challengeOutcome(address(core), betId3);

        vm.warp(bet3.resolveDeadline);
        address[] memory signers = _twoSigners();
        bytes32 digest = resolver.hashArbitrateDispute(address(core), betId3, 2, false);
        bytes[] memory sigs = _signTwo(PK_W1, PK_W2, digest);
        resolver.arbitrateDispute(address(core), betId3, 2, false, signers, sigs);
        core.resolve(betId3, "");
        assertEq(core.getBet(betId3).finalOutcome, 2);
    }

    function test_ProposalAndChallengeRejections() public {
        bytes memory data = abi.encode(_defaultConfig());

        vm.prank(proposer);
        vm.expectRevert(IOptimisticBondResolver.InvalidCoreContract.selector);
        resolver.proposeOutcome(address(0), 1, 1, 1);
        vm.prank(proposer);
        vm.expectRevert(IOptimisticBondResolver.InvalidCoreContract.selector);
        resolver.proposeOutcome(makeAddr("eoaCore"), 1, 1, 1);

        uint256 betId = _createLockedCoreBet(data);
        vm.startPrank(proposer);
        vm.expectRevert(IOptimisticBondResolver.InvalidMarketKind.selector);
        resolver.proposeOutcome(address(core), 0, betId, 1);
        vm.expectRevert(IOptimisticBondResolver.InvalidMarketKind.selector);
        resolver.proposeOutcome(address(core), 4, betId, 1);
        vm.expectRevert(IOptimisticBondResolver.InvalidOutcome.selector);
        resolver.proposeOutcome(address(core), 1, betId, 3);
        resolver.proposeOutcome(address(core), 1, betId, 1);
        vm.expectRevert(IOptimisticBondResolver.ProposalAlreadyExists.selector);
        resolver.proposeOutcome(address(core), 1, betId, 1);
        vm.stopPrank();

        vm.prank(challenger);
        vm.expectRevert(IOptimisticBondResolver.NoExistingProposal.selector);
        resolver.challengeOutcome(address(core), betId + 100);

        vm.prank(proposer);
        vm.expectRevert(IOptimisticBondResolver.SelfChallengeForbidden.selector);
        resolver.challengeOutcome(address(core), betId);

        vm.prank(challenger);
        resolver.challengeOutcome(address(core), betId);

        vm.prank(attacker);
        vm.expectRevert(IOptimisticBondResolver.ProposalNotProposed.selector);
        resolver.challengeOutcome(address(core), betId);

        uint256 betId2 = _createLockedCoreBet(data);
        vm.prank(proposer);
        resolver.proposeOutcome(address(core), 1, betId2, 1);
        IOptimisticBondResolver.Proposal memory p2 = resolver.getProposal(address(core), betId2);
        vm.warp(uint256(p2.challengeDeadline) + 1);
        vm.prank(challenger);
        vm.expectRevert(IOptimisticBondResolver.ChallengeWindowClosed.selector);
        resolver.challengeOutcome(address(core), betId2);

        // A market configured with another resolver cannot be proposed on this resolver.
        MockResolver otherResolver = new MockResolver();
        uint64 nowTs = uint64(block.timestamp);
        vm.prank(maker);
        uint256 mismatchBetId = core.createBet(
            IOpenBetCore.CreateBetParams({
                taker: taker,
                token: address(token),
                resolver: address(otherResolver),
                makerStake: 1 ether,
                takerStake: 2 ether,
                acceptDeadline: nowTs + 100,
                expiry: nowTs + 1000,
                resolveDeadline: nowTs + 10_000,
                termsHash: keccak256("mismatch"),
                resolverData: ""
            })
        );
        vm.prank(taker);
        core.acceptBet(mismatchBetId);
        vm.prank(proposer);
        vm.expectRevert(IOptimisticBondResolver.MarketResolverMismatch.selector);
        resolver.proposeOutcome(address(core), 1, mismatchBetId, 1);

        vm.prank(proposer);
        vm.expectRevert(IOptimisticBondResolver.InvalidCoreContract.selector);
        resolver.challengeOutcome(address(0), 1);
        vm.prank(proposer);
        vm.expectRevert(IOptimisticBondResolver.MarketResolverMismatch.selector);
        resolver.proposeOutcome(address(core), 1, mismatchBetId, 1);
    }

    function test_FeeOnTransferBondDepositRejected() public {
        MockFeeOnTransferERC20 feeToken = new MockFeeOnTransferERC20("Fee Token", "FEE", 0);
        OpenBetCore feeCore = new OpenBetCore(address(0), address(token), address(feeToken), address(0));
        address feeMaker = makeAddr("feeMaker");
        address feeTaker = makeAddr("feeTaker");

        feeToken.mint(feeMaker, 100 ether);
        feeToken.mint(feeTaker, 100 ether);
        feeToken.mint(proposer, 100 ether);
        feeToken.mint(challenger, 100 ether);

        vm.prank(feeMaker);
        feeToken.approve(address(feeCore), type(uint256).max);
        vm.prank(feeTaker);
        feeToken.approve(address(feeCore), type(uint256).max);
        vm.prank(proposer);
        feeToken.approve(address(resolver), type(uint256).max);
        vm.prank(challenger);
        feeToken.approve(address(resolver), type(uint256).max);

        uint64 nowTs = uint64(block.timestamp);
        bytes memory data = abi.encode(_defaultConfig());
        vm.prank(feeMaker);
        uint256 betId = feeCore.createBet(
            IOpenBetCore.CreateBetParams({
                taker: feeTaker,
                token: address(feeToken),
                resolver: address(resolver),
                makerStake: 1 ether,
                takerStake: 2 ether,
                acceptDeadline: nowTs + 100,
                expiry: nowTs + 1000,
                resolveDeadline: nowTs + 10_000,
                termsHash: keccak256("fee-token"),
                resolverData: data
            })
        );
        vm.prank(feeTaker);
        feeCore.acceptBet(betId);

        feeToken.setFeeBps(100);
        vm.prank(proposer);
        vm.expectRevert(IOptimisticBondResolver.UnsupportedTokenTransfer.selector);
        resolver.proposeOutcome(address(feeCore), 1, betId, 1);
        assertEq(
            uint8(resolver.getProposal(address(feeCore), betId).status),
            uint8(IOptimisticBondResolver.ProposalStatus.NONE)
        );

        feeToken.setFeeBps(0);
        vm.prank(proposer);
        resolver.proposeOutcome(address(feeCore), 1, betId, 1);

        feeToken.setFeeBps(100);
        vm.prank(challenger);
        vm.expectRevert(IOptimisticBondResolver.UnsupportedTokenTransfer.selector);
        resolver.challengeOutcome(address(feeCore), betId);
        assertEq(
            uint8(resolver.getProposal(address(feeCore), betId).status),
            uint8(IOptimisticBondResolver.ProposalStatus.PROPOSED)
        );

        feeToken.setFeeBps(0);
        vm.prank(challenger);
        resolver.challengeOutcome(address(feeCore), betId);
        assertEq(
            uint8(resolver.getProposal(address(feeCore), betId).status),
            uint8(IOptimisticBondResolver.ProposalStatus.CHALLENGED)
        );
    }

    // -------------------------------------------------------------------------
    // Arbitration paths
    // -------------------------------------------------------------------------

    function test_ArbitrateProposerVindicatedWithSmartWallet() public {
        MockERC1271Wallet wallet = new MockERC1271Wallet(vm.addr(PK_WALLET_OWNER));

        address[] memory arbiters = new address[](3);
        arbiters[0] = w1;
        arbiters[1] = address(wallet);
        arbiters[2] = w2;

        IOptimisticBondResolver.OptimisticConfig memory cfg = _defaultConfig();
        cfg.arbiters = arbiters;
        bytes memory data = abi.encode(cfg);

        uint256 betId = _createLockedCoreBet(data);
        _proposeAndChallenge(address(core), 1, betId, 2);

        vm.expectRevert(IOptimisticBondResolver.ProposalChallengedNotArbitrated.selector);
        core.resolve(betId, "");

        address[] memory signers = new address[](2);
        signers[0] = w1;
        signers[1] = address(wallet);

        bytes32 digest = resolver.hashArbitrateDispute(address(core), betId, 2, false);

        // Wrong EOA signature for the smart wallet is rejected.
        bytes[] memory badSigs = new bytes[](2);
        badSigs[0] = _sign(PK_W1, digest);
        badSigs[1] = _sign(PK_ATTACKER, digest);
        vm.expectRevert(
            abi.encodeWithSelector(IOptimisticBondResolver.InvalidArbiterSignature.selector, address(wallet))
        );
        resolver.arbitrateDispute(address(core), betId, 2, false, signers, badSigs);

        // Valid EOA + ERC-1271 signatures arbitrate the dispute.
        bytes[] memory sigs = new bytes[](2);
        sigs[0] = _sign(PK_W1, digest);
        sigs[1] = _sign(PK_WALLET_OWNER, digest);
        vm.prank(attacker);
        resolver.arbitrateDispute(address(core), betId, 2, false, signers, sigs);

        IOptimisticBondResolver.Proposal memory p = resolver.getProposal(address(core), betId);
        assertEq(uint8(p.status), uint8(IOptimisticBondResolver.ProposalStatus.ARBITRATED));
        assertEq(p.finalOutcome, 2);
        assertFalse(p.refundBothBonds);

        assertEq(resolver.previewClaimableBond(address(core), betId, proposer), 2 * BOND_AMOUNT);
        assertEq(resolver.previewClaimableBond(address(core), betId, challenger), 0);

        core.resolve(betId, "");
        assertEq(core.getBet(betId).finalOutcome, 2);

        uint256 recipientBefore = token.balanceOf(recipient);
        vm.prank(proposer);
        uint256 payout = resolver.claimBond(address(core), betId, recipient);
        assertEq(payout, 2 * BOND_AMOUNT);
        assertEq(token.balanceOf(recipient) - recipientBefore, 2 * BOND_AMOUNT);
        assertEq(token.balanceOf(address(resolver)), 0);

        vm.prank(challenger);
        vm.expectRevert(IOptimisticBondResolver.NothingToClaim.selector);
        resolver.claimBond(address(core), betId, recipient);
    }

    function test_ArbitrateChallengerVindicatedSettlesToVoid() public {
        bytes memory data = abi.encode(_defaultConfig());
        uint256 betId = _createLockedCoreBet(data);
        _proposeAndChallenge(address(core), 1, betId, 1);

        address[] memory signers = _twoSigners();
        bytes32 digest = resolver.hashArbitrateDispute(address(core), betId, 0, false);
        bytes[] memory sigs = _signTwo(PK_W1, PK_W2, digest);
        resolver.arbitrateDispute(address(core), betId, 0, false, signers, sigs);

        IOptimisticBondResolver.Proposal memory p = resolver.getProposal(address(core), betId);
        assertEq(uint8(p.status), uint8(IOptimisticBondResolver.ProposalStatus.ARBITRATED));
        assertEq(p.finalOutcome, 0);
        assertEq(resolver.previewClaimableBond(address(core), betId, proposer), 0);
        assertEq(resolver.previewClaimableBond(address(core), betId, challenger), 2 * BOND_AMOUNT);

        core.resolve(betId, "");
        assertEq(uint8(core.getBet(betId).status), uint8(BetTypes.BetStatus.RESOLVED));
        assertEq(core.getBet(betId).finalOutcome, 0);

        uint256 recipientBefore = token.balanceOf(recipient);
        vm.prank(challenger);
        uint256 payout = resolver.claimBond(address(core), betId, recipient);
        assertEq(payout, 2 * BOND_AMOUNT);
        assertEq(token.balanceOf(recipient) - recipientBefore, 2 * BOND_AMOUNT);
        assertEq(token.balanceOf(address(resolver)), 0);

        vm.prank(proposer);
        vm.expectRevert(IOptimisticBondResolver.NothingToClaim.selector);
        resolver.claimBond(address(core), betId, recipient);
    }

    function test_ArbitratePoolChallengerVindicatedThreeOutcome() public {
        bytes memory data = abi.encode(_defaultConfig());
        uint256 poolId = _createPool(data, 3, 3);
        vm.warp(pool.getPool(poolId).bettingCloseTime);
        _proposeAndChallenge(address(pool), 2, poolId, 1);

        address[] memory signers = _twoSigners();
        bytes32 digest = resolver.hashArbitrateDispute(address(pool), poolId, 3, false);
        bytes[] memory sigs = _signTwo(PK_W1, PK_W2, digest);
        resolver.arbitrateDispute(address(pool), poolId, 3, false, signers, sigs);

        pool.resolve(poolId, "");
        BetTypes.Pool memory resolved = pool.getPool(poolId);
        assertEq(uint8(resolved.status), uint8(BetTypes.PoolStatus.RESOLVED));
        assertEq(resolved.finalOutcome, 3);

        uint256 recipientBefore = token.balanceOf(recipient);
        vm.prank(challenger);
        uint256 payout = resolver.claimBond(address(pool), poolId, recipient);
        assertEq(payout, 2 * BOND_AMOUNT);
        assertEq(token.balanceOf(recipient) - recipientBefore, 2 * BOND_AMOUNT);
        assertEq(token.balanceOf(address(resolver)), 0);
    }

    function test_ArbitrateAmbiguousSplitRefundsBothBonds() public {
        bytes memory data = abi.encode(_defaultConfig());
        uint256 betId = _createLockedCoreBet(data);
        _proposeAndChallenge(address(core), 1, betId, 1);

        address[] memory signers = _twoSigners();
        bytes32 digest = resolver.hashArbitrateDispute(address(core), betId, 2, true);
        bytes[] memory sigs = _signTwo(PK_W1, PK_W2, digest);
        resolver.arbitrateDispute(address(core), betId, 2, true, signers, sigs);

        assertEq(resolver.previewClaimableBond(address(core), betId, proposer), BOND_AMOUNT);
        assertEq(resolver.previewClaimableBond(address(core), betId, challenger), BOND_AMOUNT);

        uint256 proposerBefore = token.balanceOf(proposer);
        vm.prank(proposer);
        uint256 propPayout = resolver.claimBond(address(core), betId, proposer);
        assertEq(propPayout, BOND_AMOUNT);
        assertEq(token.balanceOf(proposer), proposerBefore + BOND_AMOUNT);

        uint256 challengerBefore = token.balanceOf(challenger);
        vm.prank(challenger);
        uint256 chalPayout = resolver.claimBond(address(core), betId, challenger);
        assertEq(chalPayout, BOND_AMOUNT);
        assertEq(token.balanceOf(challenger), challengerBefore + BOND_AMOUNT);
        assertEq(token.balanceOf(address(resolver)), 0);

        core.resolve(betId, "");
        assertEq(core.getBet(betId).finalOutcome, 2);
    }

    function test_ForbidStakedArbiterAntiDosPoolAndCore() public {
        IOptimisticBondResolver.OptimisticConfig memory cfg = _defaultConfig();
        cfg.forbidStakedArbiter = true;
        bytes memory data = abi.encode(cfg);

        // Pool: w3 stakes 1 wei on outcome 3, so w3 becomes a staked arbiter.
        uint256 poolId = _createPool(data, 3, 2);
        vm.prank(w3);
        pool.placeBet(poolId, 3, 1, 0, "");
        assertTrue(pool.hasStake(poolId, w3));

        vm.warp(pool.getPool(poolId).bettingCloseTime);
        _proposeAndChallenge(address(pool), 2, poolId, 1);

        address[] memory badSigners = new address[](2);
        badSigners[0] = w1;
        badSigners[1] = w3;
        bytes32 poolDigest = resolver.hashArbitrateDispute(address(pool), poolId, 1, false);
        bytes[] memory badSigs = new bytes[](2);
        badSigs[0] = _sign(PK_W1, poolDigest);
        badSigs[1] = _sign(PK_W3, poolDigest);
        vm.expectRevert(abi.encodeWithSelector(IOptimisticBondResolver.StakedArbiterForbidden.selector, w3));
        resolver.arbitrateDispute(address(pool), poolId, 1, false, badSigners, badSigs);

        address[] memory goodSigners = _twoSigners();
        bytes[] memory goodSigs = _signTwo(PK_W1, PK_W2, poolDigest);
        resolver.arbitrateDispute(address(pool), poolId, 1, false, goodSigners, goodSigs);
        pool.resolve(poolId, "");
        assertEq(pool.getPool(poolId).finalOutcome, 1);

        // Core: w3 is the maker (staked); staked signature rejected, unstaked threshold settles.
        uint64 nowTs = uint64(block.timestamp);
        vm.prank(w3);
        uint256 betId = core.createBet(
            IOpenBetCore.CreateBetParams({
                taker: taker,
                token: address(token),
                resolver: address(resolver),
                makerStake: 1 ether,
                takerStake: 2 ether,
                acceptDeadline: nowTs + 100,
                expiry: nowTs + 1000,
                resolveDeadline: nowTs + 1000 + CHALLENGE_WINDOW + SETTLEMENT_BUFFER + 100,
                termsHash: keccak256("staked-maker"),
                resolverData: data
            })
        );
        vm.prank(taker);
        core.acceptBet(betId);
        assertTrue(core.hasStake(betId, w3));

        _proposeAndChallenge(address(core), 1, betId, 1);
        bytes32 coreDigest = resolver.hashArbitrateDispute(address(core), betId, 2, false);
        vm.expectRevert(abi.encodeWithSelector(IOptimisticBondResolver.StakedArbiterForbidden.selector, w3));
        resolver.arbitrateDispute(address(core), betId, 2, false, badSigners, _signTwo(PK_W1, PK_W3, coreDigest));

        address[] memory coreGoodSigners = _twoSigners();
        bytes[] memory coreGoodSigs = _signTwo(PK_W1, PK_W2, coreDigest);
        resolver.arbitrateDispute(address(core), betId, 2, false, coreGoodSigners, coreGoodSigs);
        core.resolve(betId, "");
        assertEq(core.getBet(betId).finalOutcome, 2);
    }

    function test_ArbitrateSignatureAndStateRejections() public {
        bytes memory data = abi.encode(_defaultConfig());

        vm.expectRevert(IOptimisticBondResolver.InvalidCoreContract.selector);
        resolver.arbitrateDispute(address(0), 1, 1, false, _twoSigners(), _signTwo(PK_W1, PK_W2, bytes32(0)));

        uint256 betId = _createLockedCoreBet(data);
        address[] memory signers = _twoSigners();
        bytes32 digest = resolver.hashArbitrateDispute(address(core), betId, 1, false);
        bytes[] memory sigs = _signTwo(PK_W1, PK_W2, digest);

        vm.expectRevert(IOptimisticBondResolver.NoExistingProposal.selector);
        resolver.arbitrateDispute(address(core), betId, 1, false, signers, sigs);

        vm.prank(proposer);
        resolver.proposeOutcome(address(core), 1, betId, 1);
        vm.expectRevert(IOptimisticBondResolver.ProposalNotChallenged.selector);
        resolver.arbitrateDispute(address(core), betId, 1, false, signers, sigs);

        vm.prank(challenger);
        resolver.challengeOutcome(address(core), betId);

        address[] memory oneSigner = new address[](1);
        oneSigner[0] = w1;
        bytes[] memory oneSig = new bytes[](1);
        oneSig[0] = _sign(PK_W1, digest);
        vm.expectRevert(IOptimisticBondResolver.InsufficientSignatures.selector);
        resolver.arbitrateDispute(address(core), betId, 1, false, oneSigner, oneSig);

        vm.expectRevert(IOptimisticBondResolver.InsufficientSignatures.selector);
        resolver.arbitrateDispute(address(core), betId, 1, false, signers, oneSig);

        address[] memory nonArbiterSigners = new address[](2);
        nonArbiterSigners[0] = w1;
        nonArbiterSigners[1] = attacker;
        vm.expectRevert(abi.encodeWithSelector(IOptimisticBondResolver.NotAnArbiter.selector, attacker));
        resolver.arbitrateDispute(address(core), betId, 1, false, nonArbiterSigners, sigs);

        address[] memory dupSigners = new address[](2);
        dupSigners[0] = w1;
        dupSigners[1] = w1;
        vm.expectRevert(abi.encodeWithSelector(IOptimisticBondResolver.DuplicateArbiter.selector, w1));
        resolver.arbitrateDispute(address(core), betId, 1, false, dupSigners, sigs);

        bytes[] memory wrongKeySigs = new bytes[](2);
        wrongKeySigs[0] = _sign(PK_W1, digest);
        wrongKeySigs[1] = _sign(PK_W3, digest);
        vm.expectRevert(abi.encodeWithSelector(IOptimisticBondResolver.InvalidArbiterSignature.selector, w2));
        resolver.arbitrateDispute(address(core), betId, 1, false, signers, wrongKeySigs);

        bytes[] memory garbageSigs = new bytes[](2);
        garbageSigs[0] = hex"deadbeef";
        garbageSigs[1] = _sign(PK_W2, digest);
        vm.expectRevert(abi.encodeWithSelector(IOptimisticBondResolver.InvalidArbiterSignature.selector, w1));
        resolver.arbitrateDispute(address(core), betId, 1, false, signers, garbageSigs);

        vm.expectRevert(IOptimisticBondResolver.InvalidOutcome.selector);
        resolver.arbitrateDispute(address(core), betId, 3, false, signers, sigs);

        // Valid arbitration then replay rejected.
        resolver.arbitrateDispute(address(core), betId, 1, false, signers, sigs);
        vm.expectRevert(IOptimisticBondResolver.ProposalNotChallenged.selector);
        resolver.arbitrateDispute(address(core), betId, 1, false, signers, sigs);

        // Deadline passed on a deadlocked challenge.
        uint256 betId2 = _createLockedCoreBet(data);
        _proposeAndChallenge(address(core), 1, betId2, 2);
        IOptimisticBondResolver.Proposal memory p2 = resolver.getProposal(address(core), betId2);
        vm.warp(uint256(p2.resolveDeadline) + 1);
        bytes32 digest2 = resolver.hashArbitrateDispute(address(core), betId2, 1, false);
        vm.expectRevert(IOptimisticBondResolver.ResolveDeadlinePassed.selector);
        resolver.arbitrateDispute(address(core), betId2, 1, false, _twoSigners(), _signTwo(PK_W1, PK_W2, digest2));

        // Settled market rejects arbitration.
        uint256 betId3 = _createLockedCoreBet(data);
        _proposeAndChallenge(address(core), 1, betId3, 2);
        _mutualResolveCore(betId3, 0);
        bytes32 digest3 = resolver.hashArbitrateDispute(address(core), betId3, 2, false);
        vm.expectRevert(IOptimisticBondResolver.MarketAlreadySettled.selector);
        resolver.arbitrateDispute(address(core), betId3, 2, false, _twoSigners(), _signTwo(PK_W1, PK_W2, digest3));
    }

    function test_ArbitrateCrossMarketReplayRejected() public {
        bytes memory data = abi.encode(_defaultConfig());
        uint256 betId = _createLockedCoreBet(data);
        uint256 poolId = _createPool(data, 3, 3);
        vm.warp(pool.getPool(poolId).bettingCloseTime);
        _proposeAndChallenge(address(core), 1, betId, 1);
        _proposeAndChallenge(address(pool), 2, poolId, 1);
        assertEq(betId, 1);
        assertEq(poolId, 1);

        address[] memory signers = _twoSigners();
        bytes32 coreDigest = resolver.hashArbitrateDispute(address(core), betId, 2, false);
        bytes[] memory coreSigs = _signTwo(PK_W1, PK_W2, coreDigest);

        vm.expectRevert(abi.encodeWithSelector(IOptimisticBondResolver.InvalidArbiterSignature.selector, w1));
        resolver.arbitrateDispute(address(pool), poolId, 2, false, signers, coreSigs);

        resolver.arbitrateDispute(address(core), betId, 2, false, signers, coreSigs);
        core.resolve(betId, "");
        assertEq(core.getBet(betId).finalOutcome, 2);
    }

    // -------------------------------------------------------------------------
    // Claim / preview edge cases and deadlocked challenges
    // -------------------------------------------------------------------------

    function test_PreviewAndClaimEdgeCases() public {
        bytes memory data = abi.encode(_defaultConfig());

        assertEq(resolver.previewClaimableBond(address(core), 999, proposer), 0);
        vm.prank(proposer);
        vm.expectRevert(IOptimisticBondResolver.NothingToClaim.selector);
        resolver.claimBond(address(core), 999, proposer);

        uint256 betId = _createLockedCoreBet(data);
        vm.prank(proposer);
        resolver.proposeOutcome(address(core), 1, betId, 1);

        vm.prank(proposer);
        vm.expectRevert(IOptimisticBondResolver.ZeroAddress.selector);
        resolver.claimBond(address(core), betId, address(0));

        assertEq(resolver.previewClaimableBond(address(core), betId, proposer), 0);
        assertEq(resolver.previewClaimableBond(address(core), betId, challenger), 0);
        assertEq(resolver.previewClaimableBond(address(core), betId, attacker), 0);
        assertEq(resolver.previewClaimableBond(address(core), betId, address(0)), 0);
        vm.prank(attacker);
        vm.expectRevert(IOptimisticBondResolver.NothingToClaim.selector);
        resolver.claimBond(address(core), betId, attacker);

        IOptimisticBondResolver.Proposal memory p = resolver.getProposal(address(core), betId);
        vm.warp(uint256(p.challengeDeadline) + 1);
        assertEq(resolver.previewClaimableBond(address(core), betId, proposer), BOND_AMOUNT);
        assertEq(resolver.previewClaimableBond(address(core), betId, challenger), 0);

        vm.prank(attacker);
        vm.expectRevert(IOptimisticBondResolver.NothingToClaim.selector);
        resolver.claimBond(address(core), betId, attacker);

        vm.prank(proposer);
        resolver.claimBond(address(core), betId, proposer);
        vm.prank(proposer);
        vm.expectRevert(IOptimisticBondResolver.AlreadyClaimed.selector);
        resolver.claimBond(address(core), betId, proposer);

        // Challenged before resolveDeadline: neither side claimable.
        uint256 betId2 = _createLockedCoreBet(data);
        _proposeAndChallenge(address(core), 1, betId2, 1);
        assertEq(resolver.previewClaimableBond(address(core), betId2, proposer), 0);
        assertEq(resolver.previewClaimableBond(address(core), betId2, challenger), 0);
        vm.prank(proposer);
        vm.expectRevert(IOptimisticBondResolver.NothingToClaim.selector);
        resolver.claimBond(address(core), betId2, proposer);
        vm.prank(challenger);
        vm.expectRevert(IOptimisticBondResolver.NothingToClaim.selector);
        resolver.claimBond(address(core), betId2, challenger);

        IOptimisticBondResolver.Proposal memory p2 = resolver.getProposal(address(core), betId2);
        vm.warp(uint256(p2.resolveDeadline) + 1);
        assertEq(resolver.previewClaimableBond(address(core), betId2, proposer), BOND_AMOUNT);
        assertEq(resolver.previewClaimableBond(address(core), betId2, challenger), BOND_AMOUNT);

        vm.prank(proposer);
        resolver.claimBond(address(core), betId2, proposer);
        vm.prank(proposer);
        vm.expectRevert(IOptimisticBondResolver.AlreadyClaimed.selector);
        resolver.claimBond(address(core), betId2, proposer);

        assertEq(resolver.previewClaimableBond(address(core), betId2, challenger), BOND_AMOUNT);
        vm.prank(challenger);
        resolver.claimBond(address(core), betId2, challenger);
        vm.prank(challenger);
        vm.expectRevert(IOptimisticBondResolver.AlreadyClaimed.selector);
        resolver.claimBond(address(core), betId2, challenger);
        assertEq(token.balanceOf(address(resolver)), 0);

        // Arbitrated loser has nothing to claim.
        uint256 betId3 = _createLockedCoreBet(data);
        _proposeAndChallenge(address(core), 1, betId3, 1);
        address[] memory signers = _twoSigners();
        bytes32 digest = resolver.hashArbitrateDispute(address(core), betId3, 2, false);
        resolver.arbitrateDispute(address(core), betId3, 2, false, signers, _signTwo(PK_W1, PK_W2, digest));
        assertEq(resolver.previewClaimableBond(address(core), betId3, proposer), 0);
        assertEq(resolver.previewClaimableBond(address(core), betId3, challenger), 2 * BOND_AMOUNT);
        vm.prank(proposer);
        vm.expectRevert(IOptimisticBondResolver.NothingToClaim.selector);
        resolver.claimBond(address(core), betId3, proposer);
        vm.prank(challenger);
        resolver.claimBond(address(core), betId3, challenger);
        vm.prank(challenger);
        vm.expectRevert(IOptimisticBondResolver.AlreadyClaimed.selector);
        resolver.claimBond(address(core), betId3, challenger);
        assertEq(token.balanceOf(address(resolver)), 0);
    }

    function test_DeadlockedChallengesTimeoutVoidAndConserveBondsAcrossConcurrentMarkets() public {
        bytes memory data = abi.encode(_defaultConfig());
        uint256 betId = _createLockedCoreBet(data);
        uint256 poolId = _createPool(data, 3, 3);
        vm.warp(pool.getPool(poolId).bettingCloseTime);

        _proposeAndChallenge(address(core), 1, betId, 1);
        _proposeAndChallenge(address(pool), 2, poolId, 2);
        assertEq(token.balanceOf(address(resolver)), 4 * BOND_AMOUNT);

        assertEq(resolver.previewClaimableBond(address(core), betId, proposer), 0);
        assertEq(resolver.previewClaimableBond(address(core), betId, challenger), 0);
        assertEq(resolver.previewClaimableBond(address(pool), poolId, proposer), 0);
        assertEq(resolver.previewClaimableBond(address(pool), poolId, challenger), 0);

        BetTypes.Bet memory bet = core.getBet(betId);
        BetTypes.Pool memory poolBefore = pool.getPool(poolId);
        uint64 deadline =
            bet.resolveDeadline > poolBefore.resolveDeadline ? bet.resolveDeadline : poolBefore.resolveDeadline;
        vm.warp(uint256(deadline) + 1);

        bytes32 digest = resolver.hashArbitrateDispute(address(core), betId, 1, false);
        vm.expectRevert(IOptimisticBondResolver.ResolveDeadlinePassed.selector);
        resolver.arbitrateDispute(address(core), betId, 1, false, _twoSigners(), _signTwo(PK_W1, PK_W2, digest));

        core.triggerTimeoutVoid(betId);
        pool.triggerTimeoutVoid(poolId);
        assertEq(uint8(core.getBet(betId).status), uint8(BetTypes.BetStatus.RESOLVED));
        assertEq(core.getBet(betId).finalOutcome, 0);
        assertEq(uint8(pool.getPool(poolId).status), uint8(BetTypes.PoolStatus.RESOLVED));
        assertEq(pool.getPool(poolId).finalOutcome, 0);

        uint256 totalBefore = token.balanceOf(proposer) + token.balanceOf(challenger);
        vm.prank(proposer);
        resolver.claimBond(address(core), betId, proposer);
        vm.prank(challenger);
        resolver.claimBond(address(core), betId, challenger);
        vm.prank(proposer);
        resolver.claimBond(address(pool), poolId, proposer);
        vm.prank(challenger);
        resolver.claimBond(address(pool), poolId, challenger);
        uint256 totalAfter = token.balanceOf(proposer) + token.balanceOf(challenger);
        assertEq(totalAfter - totalBefore, 4 * BOND_AMOUNT);
        assertEq(token.balanceOf(address(resolver)), 0);

        vm.prank(proposer);
        vm.expectRevert(IOptimisticBondResolver.AlreadyClaimed.selector);
        resolver.claimBond(address(core), betId, proposer);
        vm.prank(challenger);
        vm.expectRevert(IOptimisticBondResolver.AlreadyClaimed.selector);
        resolver.claimBond(address(pool), poolId, challenger);
    }

    // -------------------------------------------------------------------------
    // mutualResolve interactions
    // -------------------------------------------------------------------------

    function test_MutualResolveWhileProposedBlocksChallengeAndRefundsProposer() public {
        bytes memory data = abi.encode(_defaultConfig());
        uint256 betId = _createLockedCoreBet(data);

        vm.prank(proposer);
        resolver.proposeOutcome(address(core), 1, betId, 1);
        IOptimisticBondResolver.Proposal memory p = resolver.getProposal(address(core), betId);
        assertEq(uint8(p.status), uint8(IOptimisticBondResolver.ProposalStatus.PROPOSED));
        assertLt(block.timestamp, uint256(p.challengeDeadline));

        assertEq(resolver.previewClaimableBond(address(core), betId, proposer), 0);
        vm.prank(proposer);
        vm.expectRevert(IOptimisticBondResolver.NothingToClaim.selector);
        resolver.claimBond(address(core), betId, proposer);

        _mutualResolveCore(betId, 2);
        assertEq(uint8(core.getBet(betId).status), uint8(BetTypes.BetStatus.RESOLVED));
        assertEq(core.getBet(betId).finalOutcome, 2);

        vm.prank(challenger);
        vm.expectRevert(IOptimisticBondResolver.MarketAlreadySettled.selector);
        resolver.challengeOutcome(address(core), betId);

        assertLt(block.timestamp, uint256(p.challengeDeadline));
        assertEq(resolver.previewClaimableBond(address(core), betId, proposer), BOND_AMOUNT);

        uint256 before = token.balanceOf(proposer);
        vm.prank(proposer);
        uint256 payout = resolver.claimBond(address(core), betId, proposer);
        assertEq(payout, BOND_AMOUNT);
        assertEq(token.balanceOf(proposer) - before, BOND_AMOUNT);
        assertEq(token.balanceOf(address(resolver)), 0);

        vm.prank(proposer);
        vm.expectRevert(IOptimisticBondResolver.AlreadyClaimed.selector);
        resolver.claimBond(address(core), betId, proposer);
    }

    function test_MutualResolveWhileChallengedRefundsBothImmediately() public {
        bytes memory data = abi.encode(_defaultConfig());
        uint256 betId = _createLockedCoreBet(data);
        _proposeAndChallenge(address(core), 1, betId, 1);

        IOptimisticBondResolver.Proposal memory p = resolver.getProposal(address(core), betId);
        assertEq(uint8(p.status), uint8(IOptimisticBondResolver.ProposalStatus.CHALLENGED));

        assertEq(resolver.previewClaimableBond(address(core), betId, proposer), 0);
        assertEq(resolver.previewClaimableBond(address(core), betId, challenger), 0);
        vm.prank(proposer);
        vm.expectRevert(IOptimisticBondResolver.NothingToClaim.selector);
        resolver.claimBond(address(core), betId, proposer);
        vm.prank(challenger);
        vm.expectRevert(IOptimisticBondResolver.NothingToClaim.selector);
        resolver.claimBond(address(core), betId, challenger);

        _mutualResolveCore(betId, 1);
        assertEq(uint8(core.getBet(betId).status), uint8(BetTypes.BetStatus.RESOLVED));

        bytes32 digest = resolver.hashArbitrateDispute(address(core), betId, 1, false);
        vm.expectRevert(IOptimisticBondResolver.MarketAlreadySettled.selector);
        resolver.arbitrateDispute(address(core), betId, 1, false, _twoSigners(), _signTwo(PK_W1, PK_W2, digest));

        assertLt(block.timestamp, uint256(p.resolveDeadline));
        assertEq(resolver.previewClaimableBond(address(core), betId, proposer), BOND_AMOUNT);
        assertEq(resolver.previewClaimableBond(address(core), betId, challenger), BOND_AMOUNT);

        vm.prank(proposer);
        resolver.claimBond(address(core), betId, proposer);
        vm.prank(challenger);
        resolver.claimBond(address(core), betId, challenger);
        assertEq(token.balanceOf(address(resolver)), 0);

        vm.prank(challenger);
        vm.expectRevert(IOptimisticBondResolver.AlreadyClaimed.selector);
        resolver.claimBond(address(core), betId, challenger);
    }

    // -------------------------------------------------------------------------
    // verifyResolution view edge cases
    // -------------------------------------------------------------------------

    function test_VerifyResolutionViewAndContextChecks() public {
        bytes memory data = abi.encode(_defaultConfig());
        uint256 betId = _createLockedCoreBet(data);
        BetTypes.Bet memory bet = core.getBet(betId);
        BetTypes.ResolveContext memory ctx = BetTypes.ResolveContext({
            core: address(core),
            marketId: betId,
            numOutcomes: 2,
            observationStart: bet.lockedAt,
            expiry: bet.expiry,
            resolveDeadline: bet.resolveDeadline
        });

        vm.expectRevert(IOptimisticBondResolver.ProposalNotFinalized.selector);
        resolver.verifyResolution(ctx, data, "");

        vm.prank(proposer);
        resolver.proposeOutcome(address(core), 1, betId, 1);
        vm.expectRevert(IOptimisticBondResolver.ChallengeWindowActive.selector);
        resolver.verifyResolution(ctx, data, "");

        vm.prank(challenger);
        resolver.challengeOutcome(address(core), betId);
        vm.expectRevert(IOptimisticBondResolver.ProposalChallengedNotArbitrated.selector);
        resolver.verifyResolution(ctx, data, "");

        address[] memory signers = _twoSigners();
        bytes32 digest = resolver.hashArbitrateDispute(address(core), betId, 2, false);
        resolver.arbitrateDispute(address(core), betId, 2, false, signers, _signTwo(PK_W1, PK_W2, digest));
        assertEq(resolver.verifyResolution(ctx, data, ""), 2);

        // Unchallenged proposal becomes verifiable after challenge deadline.
        uint256 betId2 = _createLockedCoreBet(data);
        BetTypes.Bet memory bet2 = core.getBet(betId2);
        BetTypes.ResolveContext memory ctx2 = BetTypes.ResolveContext({
            core: address(core),
            marketId: betId2,
            numOutcomes: 2,
            observationStart: bet2.lockedAt,
            expiry: bet2.expiry,
            resolveDeadline: bet2.resolveDeadline
        });
        vm.prank(proposer);
        resolver.proposeOutcome(address(core), 1, betId2, 1);
        IOptimisticBondResolver.Proposal memory p2 = resolver.getProposal(address(core), betId2);
        vm.warp(uint256(p2.challengeDeadline) + 1);

        assertEq(resolver.verifyResolution(ctx2, data, ""), 1);
        BetTypes.ResolveContext memory badCtx = ctx2;
        badCtx.observationStart = p2.proposedAt + 1;
        vm.expectRevert(IOptimisticBondResolver.ProposalNotFinalized.selector);
        resolver.verifyResolution(badCtx, data, "");

        IOptimisticBondResolver.OptimisticConfig memory badCfg = _defaultConfig();
        badCfg.bondAmount = 0;
        vm.expectRevert(IOptimisticBondResolver.InvalidBondAmount.selector);
        resolver.verifyResolution(ctx2, abi.encode(badCfg), "");
        badCfg = _defaultConfig();
        badCfg.challengeWindow = 0;
        vm.expectRevert(IOptimisticBondResolver.InvalidChallengeWindow.selector);
        resolver.verifyResolution(ctx2, abi.encode(badCfg), "");
        badCfg = _defaultConfig();
        badCfg.settlementBuffer = 0;
        vm.expectRevert(IOptimisticBondResolver.InvalidSettlementBuffer.selector);
        resolver.verifyResolution(ctx2, abi.encode(badCfg), "");
    }

    // -------------------------------------------------------------------------
    // Fuzz tests
    // -------------------------------------------------------------------------

    function testFuzz_ValidateConfigBoundaries(
        uint256 bondSeed,
        uint64 challengeSeed,
        uint64 settlementSeed,
        uint64 expirySeed,
        uint64 excessSeed
    ) public {
        uint256 bondAmount = bound(bondSeed, 1, type(uint128).max);
        uint64 challengeWindow = uint64(bound(uint256(challengeSeed), 1 hours, 30 days));
        uint64 settlementBuffer = uint64(bound(uint256(settlementSeed), 1 hours, 30 days));
        uint64 localExpiry = uint64(bound(uint256(expirySeed), 1, 1e12));
        uint256 baseResolve = uint256(localExpiry) + uint256(challengeWindow) + uint256(settlementBuffer);
        uint64 localResolveDeadline = uint64(baseResolve + bound(uint256(excessSeed), 0, 30 days));

        IOptimisticBondResolver.OptimisticConfig memory cfg = _defaultConfig();
        cfg.bondAmount = bondAmount;
        cfg.challengeWindow = challengeWindow;
        cfg.settlementBuffer = settlementBuffer;
        bytes memory data = abi.encode(cfg);

        resolver.validateConfig(2, localExpiry, localResolveDeadline, data);

        vm.expectRevert(IOptimisticBondResolver.InvalidSettlementBuffer.selector);
        resolver.validateConfig(2, localExpiry, uint64(baseResolve - 1), data);
    }

    function testFuzz_UnchallengedProposalClaim(
        uint256 bondSeed,
        uint8 outcomeSeed,
        uint64 delaySeed,
        address recipientSeed
    ) public {
        uint256 bondAmount = bound(bondSeed, 1, 1e27);
        uint8 outcome = uint8(uint256(outcomeSeed) % 3);
        address customRecipient = address(uint160(uint256(keccak256(abi.encode(recipientSeed)))));
        if (
            customRecipient == address(0) || customRecipient == address(core) || customRecipient == address(pool)
                || customRecipient == address(resolver) || customRecipient == address(token)
        ) {
            customRecipient = makeAddr("fuzzRecipient");
        }

        IOptimisticBondResolver.OptimisticConfig memory cfg = _defaultConfig();
        cfg.bondAmount = bondAmount;
        bytes memory data = abi.encode(cfg);
        token.mint(proposer, bondAmount);

        uint256 betId = _createLockedCoreBet(data);
        vm.prank(proposer);
        resolver.proposeOutcome(address(core), 1, betId, outcome);

        IOptimisticBondResolver.Proposal memory p = resolver.getProposal(address(core), betId);
        uint64 delay = uint64(
            bound(
                uint256(delaySeed),
                uint256(CHALLENGE_WINDOW) + 1,
                uint256(CHALLENGE_WINDOW) + uint256(SETTLEMENT_BUFFER)
            )
        );
        vm.warp(uint256(p.proposedAt) + delay);

        core.resolve(betId, "");
        assertEq(core.getBet(betId).finalOutcome, outcome);

        uint256 recipientBefore = token.balanceOf(customRecipient);
        vm.prank(proposer);
        uint256 payout = resolver.claimBond(address(core), betId, customRecipient);
        assertEq(payout, bondAmount);
        assertEq(token.balanceOf(customRecipient) - recipientBefore, bondAmount);
        assertEq(token.balanceOf(address(resolver)), 0);
    }

    function testFuzz_ArbitrationPayoutConservation(
        uint256 bondSeed,
        uint8 proposedSeed,
        uint8 rulingSeed,
        bool refundBothBonds
    ) public {
        uint256 bondAmount = bound(bondSeed, 1, 1e27);
        uint8 proposed = uint8(uint256(proposedSeed) % 3);
        uint8 ruling = uint8(uint256(rulingSeed) % 3);

        IOptimisticBondResolver.OptimisticConfig memory cfg = _defaultConfig();
        cfg.bondAmount = bondAmount;
        bytes memory data = abi.encode(cfg);
        token.mint(proposer, bondAmount);
        token.mint(challenger, bondAmount);

        uint256 betId = _createLockedCoreBet(data);
        vm.prank(proposer);
        resolver.proposeOutcome(address(core), 1, betId, proposed);
        vm.prank(challenger);
        resolver.challengeOutcome(address(core), betId);

        bytes32 digest = resolver.hashArbitrateDispute(address(core), betId, ruling, refundBothBonds);
        resolver.arbitrateDispute(
            address(core), betId, ruling, refundBothBonds, _twoSigners(), _signTwo(PK_W1, PK_W2, digest)
        );

        uint256 propShare;
        uint256 chalShare;
        if (refundBothBonds) {
            propShare = bondAmount;
            chalShare = bondAmount;
        } else if (ruling == proposed) {
            propShare = bondAmount * 2;
        } else {
            chalShare = bondAmount * 2;
        }

        assertEq(resolver.previewClaimableBond(address(core), betId, proposer), propShare);
        assertEq(resolver.previewClaimableBond(address(core), betId, challenger), chalShare);
        assertEq(propShare + chalShare, 2 * bondAmount);

        uint256 totalPaid;
        if (propShare > 0) {
            uint256 proposerBefore = token.balanceOf(proposer);
            vm.prank(proposer);
            assertEq(resolver.claimBond(address(core), betId, proposer), propShare);
            assertEq(token.balanceOf(proposer) - proposerBefore, propShare);
            totalPaid += propShare;
        } else {
            vm.prank(proposer);
            vm.expectRevert(IOptimisticBondResolver.NothingToClaim.selector);
            resolver.claimBond(address(core), betId, proposer);
        }

        if (chalShare > 0) {
            uint256 challengerBefore = token.balanceOf(challenger);
            vm.prank(challenger);
            assertEq(resolver.claimBond(address(core), betId, challenger), chalShare);
            assertEq(token.balanceOf(challenger) - challengerBefore, chalShare);
            totalPaid += chalShare;
        } else {
            vm.prank(challenger);
            vm.expectRevert(IOptimisticBondResolver.NothingToClaim.selector);
            resolver.claimBond(address(core), betId, challenger);
        }

        assertEq(totalPaid, 2 * bondAmount);
        assertEq(token.balanceOf(address(resolver)), 0);
    }

    function test_MaliciousFakeCoreStatusFlipCannotDrainOtherMarketBonds() public {
        bytes memory honestData = abi.encode(_defaultConfig());
        uint256 victimBetId = _createLockedCoreBet(honestData);
        address victimProposer = makeAddr("victimProposer");
        address victimChallenger = makeAddr("victimChallenger");
        _fundAndApprove(victimProposer);
        _fundAndApprove(victimChallenger);

        vm.prank(victimProposer);
        resolver.proposeOutcome(address(core), 1, victimBetId, 1);
        vm.prank(victimChallenger);
        resolver.challengeOutcome(address(core), victimBetId);
        uint256 victimBonds = 2 * BOND_AMOUNT;
        assertEq(token.balanceOf(address(resolver)), victimBonds);

        // Vector 1: CHALLENGED -> FakeCore flips to RESOLVED -> proposer claims 1x ->
        // FakeCore flips back to LOCKED -> attacker tries arbitrateDispute for 2x challenger payout.
        MaliciousFlippableCore fakeCore = new MaliciousFlippableCore();
        uint64 nowTs = uint64(block.timestamp);
        fakeCore.configureBet(
            BetTypes.Bet({
                maker: attacker,
                taker: challenger,
                token: address(token),
                resolver: address(resolver),
                makerStake: 1 ether,
                takerStake: 1 ether,
                acceptDeadline: nowTs + 100,
                lockedAt: nowTs,
                expiry: nowTs + 1000,
                resolveDeadline: nowTs + 10_000,
                status: BetTypes.BetStatus.LOCKED,
                finalOutcome: 0,
                termsHash: keccak256("fake-1"),
                resolverData: honestData
            })
        );

        vm.prank(proposer);
        resolver.proposeOutcome(address(fakeCore), 1, 1, 1);
        vm.prank(challenger);
        resolver.challengeOutcome(address(fakeCore), 1);
        assertEq(token.balanceOf(address(resolver)), victimBonds + 2 * BOND_AMOUNT);

        // FakeCore reports RESOLVED so proposer claims 1x refund.
        fakeCore.setStatus(BetTypes.BetStatus.RESOLVED);
        vm.prank(proposer);
        assertEq(resolver.claimBond(address(fakeCore), 1, proposer), BOND_AMOUNT);

        // FakeCore flips back to LOCKED and attempts to arbitrate a 2x payout to challenger.
        fakeCore.setStatus(BetTypes.BetStatus.LOCKED);
        address[] memory signers = _twoSigners();
        bytes32 digest = resolver.hashArbitrateDispute(address(fakeCore), 1, 2, false);
        bytes[] memory sigs = _signTwo(PK_W1, PK_W2, digest);
        vm.expectRevert(IOptimisticBondResolver.MarketAlreadySettled.selector);
        resolver.arbitrateDispute(address(fakeCore), 1, 2, false, signers, sigs);

        // Even if FakeCore now starts reverting on getBet(), the challenger's 1x refund remains latched & claimable.
        fakeCore.setRevertOnRead(true);
        assertEq(resolver.previewClaimableBond(address(fakeCore), 1, challenger), BOND_AMOUNT);
        vm.prank(challenger);
        assertEq(resolver.claimBond(address(fakeCore), 1, challenger), BOND_AMOUNT);
        assertEq(token.balanceOf(address(resolver)), victimBonds);

        // Vector 2: PROPOSED -> FakeCore flips to RESOLVED -> proposer claims 1x ->
        // FakeCore flips back to LOCKED -> attacker tries challengeOutcome + arbitrateDispute.
        fakeCore.setRevertOnRead(false);
        fakeCore.setStatus(BetTypes.BetStatus.LOCKED);
        vm.prank(proposer);
        resolver.proposeOutcome(address(fakeCore), 1, 2, 1);
        fakeCore.setStatus(BetTypes.BetStatus.RESOLVED);
        vm.prank(proposer);
        assertEq(resolver.claimBond(address(fakeCore), 2, proposer), BOND_AMOUNT);

        fakeCore.setStatus(BetTypes.BetStatus.LOCKED);
        vm.prank(challenger);
        vm.expectRevert(IOptimisticBondResolver.MarketAlreadySettled.selector);
        resolver.challengeOutcome(address(fakeCore), 2);

        // Victim market's 2x bond pool remains 100% intact.
        assertEq(token.balanceOf(address(resolver)), victimBonds);
    }

    // -------------------------------------------------------------------------
    // Internal helpers
    // -------------------------------------------------------------------------

    function _fundAndApprove(address account) internal {
        token.mint(account, 1_000_000 ether);
        vm.startPrank(account);
        token.approve(address(core), type(uint256).max);
        token.approve(address(pool), type(uint256).max);
        token.approve(address(resolver), type(uint256).max);
        vm.stopPrank();
    }

    function _defaultConfig() internal view returns (IOptimisticBondResolver.OptimisticConfig memory cfg) {
        address[] memory arbiters = new address[](3);
        arbiters[0] = w1;
        arbiters[1] = w2;
        arbiters[2] = w3;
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

    function _createLockedCoreBet(bytes memory resolverData) internal returns (uint256 betId) {
        uint64 nowTs = uint64(block.timestamp);
        uint64 localAcceptDeadline = nowTs + 100;
        uint64 localExpiry = nowTs + 1000;
        uint64 localResolveDeadline = localExpiry + CHALLENGE_WINDOW + SETTLEMENT_BUFFER + 100;

        vm.prank(maker);
        betId = core.createBet(
            IOpenBetCore.CreateBetParams({
                taker: taker,
                token: address(token),
                resolver: address(resolver),
                makerStake: 1 ether,
                takerStake: 2 ether,
                acceptDeadline: localAcceptDeadline,
                expiry: localExpiry,
                resolveDeadline: localResolveDeadline,
                termsHash: keccak256("core-terms"),
                resolverData: resolverData
            })
        );
        vm.prank(taker);
        core.acceptBet(betId);
    }

    function _createPool(bytes memory resolverData, uint8 numOutcomes, uint8 activeOutcomes)
        internal
        returns (uint256 poolId)
    {
        uint64 nowTs = uint64(block.timestamp);
        uint64 localBettingCloseTime = nowTs + 100;
        uint64 localExpiry = nowTs + 1000;
        uint64 localResolveDeadline = localExpiry + CHALLENGE_WINDOW + SETTLEMENT_BUFFER + 100;

        vm.prank(maker);
        poolId = pool.createPool(
            IOpenBetPool.CreatePoolParams({
                token: address(token),
                resolver: address(resolver),
                gateSigner: address(0),
                bettingCloseTime: localBettingCloseTime,
                expiry: localExpiry,
                resolveDeadline: localResolveDeadline,
                numOutcomes: numOutcomes,
                maxStakePerUser: 0,
                termsHash: keccak256("pool-terms"),
                resolverData: resolverData
            })
        );

        for (uint8 o = 1; o <= activeOutcomes; ++o) {
            address bettor = bettors[(uint256(o) - 1) % bettors.length];
            vm.prank(bettor);
            pool.placeBet(poolId, o, 1 ether, 0, "");
        }
    }

    function _proposeAndChallenge(address coreAddr, uint8 marketKind, uint256 marketId, uint8 proposedOutcome)
        internal
    {
        vm.prank(proposer);
        resolver.proposeOutcome(coreAddr, marketKind, marketId, proposedOutcome);
        vm.prank(challenger);
        resolver.challengeOutcome(coreAddr, marketId);
    }

    function _mutualResolveCore(uint256 betId, uint8 outcome) internal {
        uint256 sigDeadline = block.timestamp + 1 days;
        bytes32 digest = core.hashMutualResolve(betId, outcome, sigDeadline);
        bytes memory makerSig = _sign(PK_MAKER, digest);
        bytes memory takerSig = _sign(PK_TAKER, digest);
        core.mutualResolve(betId, outcome, sigDeadline, makerSig, takerSig);
    }

    function _twoSigners() internal view returns (address[] memory signers) {
        signers = new address[](2);
        signers[0] = w1;
        signers[1] = w2;
    }

    function _signTwo(uint256 pkA, uint256 pkB, bytes32 digest) internal pure returns (bytes[] memory sigs) {
        sigs = new bytes[](2);
        sigs[0] = _sign(pkA, digest);
        sigs[1] = _sign(pkB, digest);
    }

    function _sign(uint256 pk, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }
}
