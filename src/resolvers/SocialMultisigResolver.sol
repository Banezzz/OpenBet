// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";

import {BetTypes} from "../libraries/BetTypes.sol";
import {IMarketStakeQuery} from "../interfaces/IMarketStakeQuery.sol";
import {IResolver} from "../interfaces/IResolver.sol";

/// @title SocialMultisigResolver
/// @notice Stateless M-of-N off-chain multisig resolver with EIP-712 domain binding,
///         duplicate signer protection, optional early resolution, and optional
///         staked-witness exclusion that only checks actual signers.
contract SocialMultisigResolver is IResolver, EIP712 {
    bytes32 public constant WITNESS_VOTE_TYPEHASH =
        keccak256("WitnessVote(address core,uint256 marketId,uint8 outcome)");

    error InvalidWitnessList();
    error InvalidThreshold();
    error EarlyResolveNotAllowed();
    error InvalidOutcome();
    error InsufficientSignatures();
    error NotAWitness(address signer);
    error DuplicateSigner(address signer);
    error StakedWitnessForbidden(address signer);
    error InvalidWitnessSignature(address signer);

    constructor() EIP712("OpenBetSocialMultisigResolver", "1") {}

    // -------------------------------------------------------------------------
    // EIP-712 helpers
    // -------------------------------------------------------------------------

    function DOMAIN_SEPARATOR() external view returns (bytes32) {
        return _domainSeparatorV4();
    }

    function hashWitnessVote(address core, uint256 marketId, uint8 outcome) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(WITNESS_VOTE_TYPEHASH, core, marketId, outcome)));
    }

    // -------------------------------------------------------------------------
    // IResolver
    // -------------------------------------------------------------------------

    function validateConfig(uint8, uint64, uint64, bytes calldata resolverData) external pure override {
        BetTypes.MultisigConfig memory cfg = abi.decode(resolverData, (BetTypes.MultisigConfig));
        _validateMultisigConfig(cfg);
    }

    function verifyResolution(BetTypes.ResolveContext calldata ctx, bytes calldata resolverData, bytes calldata proof)
        external
        view
        override
        returns (uint8)
    {
        BetTypes.MultisigConfig memory cfg = abi.decode(resolverData, (BetTypes.MultisigConfig));
        _validateMultisigConfig(cfg);

        BetTypes.MultisigProof memory p = abi.decode(proof, (BetTypes.MultisigProof));

        if (!cfg.allowEarlyResolve && block.timestamp < ctx.expiry) revert EarlyResolveNotAllowed();
        if (p.outcome > ctx.numOutcomes) revert InvalidOutcome();

        uint256 signerCount = p.signers.length;
        if (signerCount != p.signatures.length || signerCount < cfg.threshold) revert InsufficientSignatures();

        bytes32 digest = hashWitnessVote(ctx.core, ctx.marketId, p.outcome);
        _verifySigners(ctx, cfg, p, digest);

        return p.outcome;
    }

    // -------------------------------------------------------------------------
    // Internal helpers
    // -------------------------------------------------------------------------

    function _validateMultisigConfig(BetTypes.MultisigConfig memory cfg) private pure {
        uint256 len = cfg.witnesses.length;
        if (len == 0 || len > BetTypes.MAX_WITNESSES) revert InvalidWitnessList();
        if (cfg.threshold == 0 || cfg.threshold > len) revert InvalidThreshold();

        for (uint256 i = 0; i < len; ++i) {
            address witness = cfg.witnesses[i];
            if (witness == address(0)) revert InvalidWitnessList();
            for (uint256 j = 0; j < i; ++j) {
                if (cfg.witnesses[j] == witness) revert InvalidWitnessList();
            }
        }
    }

    function _verifySigners(
        BetTypes.ResolveContext calldata ctx,
        BetTypes.MultisigConfig memory cfg,
        BetTypes.MultisigProof memory p,
        bytes32 digest
    ) private view {
        uint256 signerCount = p.signers.length;
        uint256 seenMask = 0;
        bool checkStake = cfg.forbidStakedWitness;
        address[] memory witnesses = cfg.witnesses;

        for (uint256 i = 0; i < signerCount; ++i) {
            address signer = p.signers[i];
            uint256 witnessIndex = _findWitness(witnesses, signer);
            if (witnessIndex == type(uint256).max) revert NotAWitness(signer);

            uint256 bit = uint256(1) << witnessIndex;
            if ((seenMask & bit) != 0) revert DuplicateSigner(signer);
            seenMask |= bit;

            if (checkStake && IMarketStakeQuery(ctx.core).hasStake(ctx.marketId, signer)) {
                revert StakedWitnessForbidden(signer);
            }

            if (!SignatureChecker.isValidSignatureNow(signer, digest, p.signatures[i])) {
                revert InvalidWitnessSignature(signer);
            }
        }
    }

    function _findWitness(address[] memory witnesses, address signer) private pure returns (uint256) {
        uint256 len = witnesses.length;
        for (uint256 j = 0; j < len; ++j) {
            if (witnesses[j] == signer) return j;
        }
        return type(uint256).max;
    }
}
