import { describe, expect, it } from "vitest";
import {
  concat,
  encodeAbiParameters,
  encodeErrorResult,
  encodeFunctionData,
  getAddress,
  isAddress,
  keccak256,
  toBytes,
  toFunctionSelector,
  zeroHash,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";

import { ChainlinkPriceResolverABI } from "../abi/ChainlinkPriceResolver";
import { IERC20ErrorsABI } from "../abi/IERC20Errors";
import { OpenBetCoreABI } from "../abi/OpenBetCore";
import { OpenBetNativeRouterABI } from "../abi/OpenBetNativeRouter";
import { OpenBetOrderABI } from "../abi/OpenBetOrder";
import { SocialMultisigResolverABI } from "../abi/SocialMultisigResolver";
import { resolveMarketRoute } from "../components/market-routing";
import { SUPPORTED_CHAINS, getChainRpcUrl, getSupportedChain } from "../config/chains";
import {
  KNOWN_CHAINLINK_PRICE_FEEDS,
  classifyPriceFeed,
  classifyResolver,
  resolveDeployment,
  verifyMarketContract,
  type DeploymentRegistry,
} from "../config/deployments";
import {
  MAX_UINT80,
  PRICE_MODE,
  decodeChainlinkConfig,
  decodeChainlinkProof,
  decodeMultisigConfig,
  decodeMultisigProof,
  encodeChainlinkConfig,
  encodeChainlinkProof,
  encodeMultisigConfig,
  encodeMultisigProof,
  isByteHex,
  validateMultisigProof,
  type ChainlinkConfig,
  type MultisigConfig,
} from "../lib/codecs";
import {
  EIP5267_DOMAIN_ABI,
  ERC6492_MAGIC_BYTES,
  SECP256K1_N,
  aggregateWitnessVotes,
  buildErc20PermitTypedData,
  buildMutualResolveTypedData,
  buildOrderInviteTypedData,
  buildPoolInviteTypedData,
  buildWitnessVoteTypedData,
  hashMutualResolveTypedData,
  hashOrderInviteTypedData,
  hashPoolInviteTypedData,
  hashWitnessVoteTypedData,
  parseOrderInviteTicket,
  resolveErc20PermitDomain,
  serializeOrderInviteTicket,
  splitPermitSignature,
  verifyOrderInviteSignature,
  type OrderInviteTicketV1,
  type ResolvedErc20PermitDomain,
  inspectAndUnwrapSignature,
  isValidLowSEcdsaSignatureShape,
  verifyOnChainCompatibleTypedSignature,
  type WitnessVoteTicket,
} from "../lib/eip712";
import { decodeOpenBetError } from "../lib/errors";
import {
  DEFAULT_MAX_TOUCH_SCAN,
  buildEvmMobileWalletDeepLinks,
  buildMarketQuery,
  buildPhaseRoundId,
  buildSocialShareUrl,
  buildSolanaMarketQuery,
  buildSolanaMobileWalletDeepLinks,
  computeCoreImpliedOdds as computeCoreImpliedOddsForTest,
  computeOrderEffectiveMinFill,
  computeOrderFillerPayout,
  computeOrderMakerPayout,
  computeOrderMatchedMakerSlice,
  computePoolProjectedPayout as computePoolProjectedPayoutForTest,
  deriveChainFamilyFromQuery,
  deriveChainlinkOutcomeLabels,
  encodeTermsPayload,
  evaluateDeadlineBuffer,
  findExpiryAnchorRound,
  formatTokenAmount,
  isMobileUserAgent,
  marketStorageKey,
  parseMarketQuery,
  parseSolanaMarketQuery,
  parseTokenAmount,
  stripInviteSecretsFromQuery,
  sanitizeDisplayText,
  scanTouchRound,
  scanTouchRoundDetailed,
  splitPhaseRoundId,
  verifyTermsPayload,
  type ChainlinkRoundData,
  type MarketRef,
  type TermsEnvelopeV1,
} from "../lib";
import { formatTemplate, getDictionary } from "../i18n";

const addr = (byte: string): Address => getAddress(`0x${byte.repeat(20)}`);

const W1 = addr("1a");
const W2 = addr("2b");
const W3 = addr("3c");
const W4 = addr("4d");
const W5 = addr("5e");

const CORE = addr("11");
const POOL = addr("22");
const SOCIAL = addr("33");
const CHAINLINK = addr("44");
const CORE_B = addr("55");
const POOL_B = addr("66");
const SOCIAL_B = addr("77");
const CHAINLINK_B = addr("88");

function expectedDigest(params: {
  domainName: string;
  chainId: number;
  verifyingContract: Address;
  typeString: string;
  structHash: Hex;
}): Hex {
  const domainTypehash = keccak256(
    toBytes("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
  );
  const domainSeparator = keccak256(
    encodeAbiParameters(
      [
        { type: "bytes32" },
        { type: "bytes32" },
        { type: "bytes32" },
        { type: "uint256" },
        { type: "address" },
      ],
      [
        domainTypehash,
        keccak256(toBytes(params.domainName)),
        keccak256(toBytes("1")),
        BigInt(params.chainId),
        params.verifyingContract,
      ],
    ),
  );
  return keccak256(concat(["0x1901", domainSeparator, params.structHash]));
}

describe("Solidity-exact ABI codecs", () => {
  it("encodes MultisigConfig as a single dynamic tuple with a leading 0x20 offset", () => {
    const config: MultisigConfig = {
      witnesses: [W1, W2, W3],
      threshold: 2,
      allowEarlyResolve: false,
      forbidStakedWitness: true,
    };
    const encoded = encodeMultisigConfig(config);
    expect(encoded.slice(0, 66)).toBe(
      "0x0000000000000000000000000000000000000000000000000000000000000020",
    );
    expect(decodeMultisigConfig(encoded)).toEqual(config);
    expect(decodeMultisigConfig(encoded.toLowerCase() as Hex)).toEqual(config);
  });

  it("validates MultisigConfig witnesses and threshold", () => {
    const base: MultisigConfig = {
      witnesses: [W1],
      threshold: 1,
      allowEarlyResolve: true,
      forbidStakedWitness: false,
    };
    expect(() => encodeMultisigConfig({ ...base, witnesses: [] })).toThrow();
    expect(() => encodeMultisigConfig({ ...base, witnesses: Array.from({ length: 33 }, () => W1) })).toThrow();
    expect(() =>
      encodeMultisigConfig({ ...base, witnesses: ["0x0000000000000000000000000000000000000000"] }),
    ).toThrow();
    expect(() => encodeMultisigConfig({ ...base, witnesses: [W1, getAddress(W1.toLowerCase())] })).toThrow();
    expect(() => encodeMultisigConfig({ ...base, threshold: 0 })).toThrow();
    expect(() => encodeMultisigConfig({ ...base, threshold: 2 })).toThrow();
    expect(() => encodeMultisigConfig({ ...base, witnesses: ["0xnot-an-address"] })).toThrow();
  });

  it("encodes MultisigProof as a single dynamic tuple with a leading 0x20 offset", () => {
    const proof = {
      outcome: 2,
      signers: [W1, W2],
      signatures: ["0x1234" as Hex, "0xabcd" as Hex],
    };
    const encoded = encodeMultisigProof(proof);
    expect(encoded.slice(0, 66)).toBe(
      "0x0000000000000000000000000000000000000000000000000000000000000020",
    );
    expect(decodeMultisigProof(encoded)).toEqual(proof);
    expect(() =>
      encodeMultisigProof({ outcome: 2, signers: [W1], signatures: [] }),
    ).toThrow();
    expect(() =>
      encodeMultisigProof({
        outcome: 256,
        signers: [W1],
        signatures: ["0x1234"],
      }),
    ).toThrow();
  });

  it("encodes ChainlinkConfig as a flat static tuple and validates bounds", () => {
    const expiryConfig: ChainlinkConfig = {
      priceFeed: W1,
      targetPrice: 100_000n,
      mode: PRICE_MODE.EXPIRY_GTE,
      maxStaleness: 60n,
      touchChallengeWindow: 0n,
    };
    const encodedExpiry = encodeChainlinkConfig(expiryConfig);
    expect((encodedExpiry.length - 2) / 2).toBe(160);
    expect(encodedExpiry.slice(0, 66).toLowerCase()).toBe(
      `0x${"0".repeat(24)}${W1.slice(2).toLowerCase()}`,
    );
    expect(decodeChainlinkConfig(encodedExpiry)).toEqual(expiryConfig);

    const touchConfig: ChainlinkConfig = {
      priceFeed: W2,
      targetPrice: 2_500_00000000n,
      mode: PRICE_MODE.TOUCH_LTE,
      maxStaleness: 3600n,
      touchChallengeWindow: 3600n,
    };
    expect(decodeChainlinkConfig(encodeChainlinkConfig(touchConfig))).toEqual(touchConfig);

    expect(() => encodeChainlinkConfig({ ...expiryConfig, priceFeed: "0x0000000000000000000000000000000000000000" })).toThrow();
    expect(() => encodeChainlinkConfig({ ...expiryConfig, targetPrice: 0n })).toThrow();
    expect(() => encodeChainlinkConfig({ ...expiryConfig, maxStaleness: 59n })).toThrow();
    expect(() => encodeChainlinkConfig({ ...expiryConfig, touchChallengeWindow: 3600n })).toThrow();
    expect(() =>
      encodeChainlinkConfig({ ...touchConfig, touchChallengeWindow: 3599n }),
    ).toThrow();
  });

  it("encodes ChainlinkProof as a flat static tuple with uint80 bounds", () => {
    const proof = { isTouchClaim: true, roundId: 7n, nextRoundId: MAX_UINT80 };
    const encoded = encodeChainlinkProof(proof);
    expect((encoded.length - 2) / 2).toBe(96);
    expect(decodeChainlinkProof(encoded)).toEqual(proof);
    expect(() => encodeChainlinkProof({ ...proof, roundId: MAX_UINT80 + 1n })).toThrow();
    expect(() => encodeChainlinkProof({ ...proof, nextRoundId: -1n })).toThrow();
  });

  it("matches the Solidity golden vectors from test_GoldenVectorsForFrontendCodecs", () => {
    const encodedConfig = encodeMultisigConfig({
      witnesses: [addr("11"), addr("22")],
      threshold: 2,
      allowEarlyResolve: true,
      forbidStakedWitness: true,
    });
    expect(encodedConfig.toLowerCase()).toBe(
      "0x00000000000000000000000000000000000000000000000000000000000000200000000000000000000000000000000000000000000000000000000000000080000000000000000000000000000000000000000000000000000000000000000200000000000000000000000000000000000000000000000000000000000000010000000000000000000000000000000000000000000000000000000000000001000000000000000000000000000000000000000000000000000000000000000200000000000000000000000011111111111111111111111111111111111111110000000000000000000000002222222222222222222222222222222222222222",
    );
    expect(keccak256(encodedConfig)).toBe(
      "0x3d1538083e90dcc97ff9df230f69f965efac05f9652295f910b9e5db440b7cf7",
    );

    const encodedProof = encodeMultisigProof({
      outcome: 1,
      signers: [addr("11")],
      signatures: ["0x1234"],
    });
    expect(encodedProof.toLowerCase()).toBe(
      "0x00000000000000000000000000000000000000000000000000000000000000200000000000000000000000000000000000000000000000000000000000000001000000000000000000000000000000000000000000000000000000000000006000000000000000000000000000000000000000000000000000000000000000a0000000000000000000000000000000000000000000000000000000000000000100000000000000000000000011111111111111111111111111111111111111110000000000000000000000000000000000000000000000000000000000000001000000000000000000000000000000000000000000000000000000000000002000000000000000000000000000000000000000000000000000000000000000021234000000000000000000000000000000000000000000000000000000000000",
    );
    expect(keccak256(encodedProof)).toBe(
      "0x22039fdcd3d5a70c179f6f8555341446465133e0d199122db18145975d7ba210",
    );

    const encodedChainlinkConfig = encodeChainlinkConfig({
      priceFeed: addr("33"),
      targetPrice: 300_000_000_000n,
      mode: 2,
      maxStaleness: 300n,
      touchChallengeWindow: 3600n,
    });
    expect(encodedChainlinkConfig.toLowerCase()).toBe(
      "0x000000000000000000000000333333333333333333333333333333333333333300000000000000000000000000000000000000000000000000000045d964b8000000000000000000000000000000000000000000000000000000000000000002000000000000000000000000000000000000000000000000000000000000012c0000000000000000000000000000000000000000000000000000000000000e10",
    );
    expect(keccak256(encodedChainlinkConfig)).toBe(
      "0x872d68476a4b996b080b5b3a699e4b0f4aead1bc6a7f3933896169a07ba5eed1",
    );

    const encodedChainlinkProof = encodeChainlinkProof({
      isTouchClaim: true,
      roundId: (1n << 64n) | 42n,
      nextRoundId: (2n << 64n) | 1n,
    });
    expect(encodedChainlinkProof.toLowerCase()).toBe(
      "0x0000000000000000000000000000000000000000000000000000000000000001000000000000000000000000000000000000000000000001000000000000002a0000000000000000000000000000000000000000000000020000000000000001",
    );
    expect(keccak256(encodedChainlinkProof)).toBe(
      "0x45d8144beca2798620868e8377da25a521f8aac86633fcf4a554cb90e2eb274b",
    );
  });

  it("enforces even-length non-empty byte hex in isByteHex and validateMultisigProof", () => {
    expect(isByteHex("0x1234")).toBe(true);
    expect(isByteHex("0x")).toBe(false);
    expect(isByteHex("0x", { allowEmpty: true })).toBe(true);
    expect(isByteHex("0x1")).toBe(false);
    expect(isByteHex("0x1", { allowEmpty: true })).toBe(false);
    expect(isByteHex("1234")).toBe(false);
    expect(isByteHex(0x1234)).toBe(false);

    expect(() =>
      validateMultisigProof({ outcome: 1, signers: [W1], signatures: ["0x1" as Hex] }),
    ).toThrow();
    expect(() =>
      validateMultisigProof({ outcome: 1, signers: [W1], signatures: ["0x" as Hex] }),
    ).toThrow();
    expect(
      validateMultisigProof({ outcome: 1, signers: [W1], signatures: ["0xABCD" as Hex] }),
    ).toEqual({ outcome: 1, signers: [W1], signatures: ["0xabcd"] });
  });
});

describe("EIP-712 typed data", () => {
  it("matches the Solidity MutualResolve digest", () => {
    const params = {
      chainId: 8453,
      coreAddress: CORE,
      betId: 5n,
      outcome: 1,
      deadline: 1_900_000_000n,
    };
    const typed = buildMutualResolveTypedData(params);
    expect(typed.domain).toEqual({
      name: "OpenBetCore",
      version: "1",
      chainId: 8453,
      verifyingContract: CORE,
    });
    expect(typed.primaryType).toBe("MutualResolve");

    const structHash = keccak256(
      encodeAbiParameters(
        [{ type: "bytes32" }, { type: "uint256" }, { type: "uint8" }, { type: "uint256" }],
        [
          keccak256(toBytes("MutualResolve(uint256 betId,uint8 outcome,uint256 deadline)")),
          params.betId,
          params.outcome,
          params.deadline,
        ],
      ),
    );
    const expected = expectedDigest({
      domainName: "OpenBetCore",
      chainId: params.chainId,
      verifyingContract: CORE,
      typeString: "MutualResolve(uint256 betId,uint8 outcome,uint256 deadline)",
      structHash,
    });
    expect(hashMutualResolveTypedData(params)).toBe(expected);
  });

  it("matches the Solidity PoolInvite digest", () => {
    const params = {
      chainId: 42161,
      poolAddress: POOL,
      poolId: 9n,
      bettor: W3,
      deadline: 1_800_000_000n,
    };
    const typed = buildPoolInviteTypedData(params);
    expect(typed.domain).toEqual({
      name: "OpenBetPool",
      version: "1",
      chainId: 42161,
      verifyingContract: POOL,
    });
    const structHash = keccak256(
      encodeAbiParameters(
        [{ type: "bytes32" }, { type: "uint256" }, { type: "address" }, { type: "uint256" }],
        [
          keccak256(toBytes("PoolInvite(uint256 poolId,address bettor,uint256 deadline)")),
          params.poolId,
          params.bettor,
          params.deadline,
        ],
      ),
    );
    const expected = expectedDigest({
      domainName: "OpenBetPool",
      chainId: params.chainId,
      verifyingContract: POOL,
      typeString: "PoolInvite(uint256 poolId,address bettor,uint256 deadline)",
      structHash,
    });
    expect(hashPoolInviteTypedData(params)).toBe(expected);
  });

  it("matches the Solidity WitnessVote digest and binds the core address", () => {
    const params = {
      chainId: 10,
      resolverAddress: SOCIAL,
      coreAddress: CORE,
      marketId: 3n,
      outcome: 2,
    };
    const typed = buildWitnessVoteTypedData(params);
    expect(typed.domain).toEqual({
      name: "OpenBetSocialMultisigResolver",
      version: "1",
      chainId: 10,
      verifyingContract: SOCIAL,
    });
    expect(typed.message.core).toBe(CORE);

    const structHash = keccak256(
      encodeAbiParameters(
        [{ type: "bytes32" }, { type: "address" }, { type: "uint256" }, { type: "uint8" }],
        [
          keccak256(toBytes("WitnessVote(address core,uint256 marketId,uint8 outcome)")),
          params.coreAddress,
          params.marketId,
          params.outcome,
        ],
      ),
    );
    const expected = expectedDigest({
      domainName: "OpenBetSocialMultisigResolver",
      chainId: params.chainId,
      verifyingContract: SOCIAL,
      typeString: "WitnessVote(address core,uint256 marketId,uint8 outcome)",
      structHash,
    });
    expect(hashWitnessVoteTypedData(params)).toBe(expected);

    const poolReplay = hashWitnessVoteTypedData({ ...params, coreAddress: POOL });
    expect(poolReplay).not.toBe(expected);
  });
});

describe("ERC-6492 inspection and anti-DoS witness aggregation", () => {
  it("unwraps deployed ERC-6492 signatures and flags counterfactual wallets", () => {
    const innerSig = `0x${"ab".repeat(65)}` as Hex;
    const factory = addr("9a");
    const callData = "0x12345678" as Hex;
    const body = encodeAbiParameters(
      [{ type: "address" }, { type: "bytes" }, { type: "bytes" }],
      [factory, callData, innerSig],
    );
    const wrapped = `${body}${ERC6492_MAGIC_BYTES.slice(2)}` as Hex;

    expect(inspectAndUnwrapSignature(wrapped, true)).toEqual({
      status: "ready",
      unwrappedSignature: innerSig,
      wasErc6492: true,
    });
    expect(inspectAndUnwrapSignature(wrapped, false)).toEqual({
      status: "undeployed-erc6492",
      unwrappedSignature: wrapped,
      wasErc6492: true,
    });

    const plain = `0x${"cd".repeat(65)}` as Hex;
    expect(inspectAndUnwrapSignature(plain, true)).toEqual({
      status: "ready",
      unwrappedSignature: plain,
      wasErc6492: false,
    });
    expect(() =>
      inspectAndUnwrapSignature(`0x${ERC6492_MAGIC_BYTES.slice(2)}` as Hex, true),
    ).toThrow();
  });

  it("aggregates matching votes in witness order and slices to threshold", () => {
    const config: MultisigConfig = {
      witnesses: [W1, W2, W3],
      threshold: 2,
      allowEarlyResolve: false,
      forbidStakedWitness: true,
    };
    const target = { chainId: 8453, resolver: SOCIAL, core: CORE, marketId: 7n, outcome: 1 };
    const sig = (n: number): Hex => `0x${n.toString(16).padStart(4, "0")}` as Hex;

    const votes: WitnessVoteTicket[] = [
      { chainId: 8453, resolver: SOCIAL, core: CORE, marketId: "7", outcome: 1, signer: W3, signature: sig(3) },
      { chainId: 1, resolver: SOCIAL, core: CORE, marketId: "7", outcome: 1, signer: W1, signature: sig(99) },
      { chainId: 8453, resolver: SOCIAL_B, core: CORE, marketId: "7", outcome: 1, signer: W1, signature: sig(98) },
      { chainId: 8453, resolver: SOCIAL, core: CORE_B, marketId: "7", outcome: 1, signer: W1, signature: sig(97) },
      { chainId: 8453, resolver: SOCIAL, core: CORE, marketId: "8", outcome: 1, signer: W1, signature: sig(96) },
      { chainId: 8453, resolver: SOCIAL, core: CORE, marketId: "7", outcome: 2, signer: W1, signature: sig(95) },
      { chainId: 8453, resolver: SOCIAL, core: CORE, marketId: "007", outcome: 1, signer: W2, signature: sig(2) },
      { chainId: 8453, resolver: SOCIAL, core: CORE, marketId: "7", outcome: 1, signer: W1, signature: sig(1) },
      { chainId: 8453, resolver: SOCIAL, core: CORE, marketId: "7", outcome: 1, signer: W1, signature: sig(50) },
      { chainId: 8453, resolver: SOCIAL, core: CORE, marketId: "7", outcome: 1, signer: W5, signature: sig(5) },
    ];

    expect(aggregateWitnessVotes(config, target, votes)).toEqual({
      outcome: 1,
      signers: [W1, W2],
      signatures: [sig(1), sig(2)],
    });
  });

  it("excludes staked witnesses only when forbidStakedWitness is enabled", () => {
    const baseConfig: MultisigConfig = {
      witnesses: [W1, W2, W3, W4],
      threshold: 2,
      allowEarlyResolve: false,
      forbidStakedWitness: true,
    };
    const target = { chainId: 8453, resolver: SOCIAL, core: CORE, marketId: "12", outcome: 2 };
    const votes: WitnessVoteTicket[] = [W1, W2, W3, W4].map((signer, index) => ({
      chainId: 8453,
      resolver: SOCIAL,
      core: CORE,
      marketId: "12",
      outcome: 2,
      signer,
      signature: `0x${(index + 1).toString(16).padStart(4, "0")}` as Hex,
    }));

    const staked = new Set([W2.toLowerCase()]);
    expect(aggregateWitnessVotes(baseConfig, target, votes, staked)).toEqual({
      outcome: 2,
      signers: [W1, W3],
      signatures: ["0x0001", "0x0003"],
    });

    const allowStaked = { ...baseConfig, forbidStakedWitness: false };
    expect(aggregateWitnessVotes(allowStaked, target, votes, staked)).toEqual({
      outcome: 2,
      signers: [W1, W2],
      signatures: ["0x0001", "0x0002"],
    });

    const allButOneStaked = new Set([
      W2.toLowerCase(),
      W3.toLowerCase(),
      W4.toLowerCase(),
    ]);
    expect(aggregateWitnessVotes(baseConfig, target, votes, allButOneStaked)).toBeNull();
  });

  it("ignores odd-length and empty witness vote signatures", () => {
    const config: MultisigConfig = {
      witnesses: [W1],
      threshold: 1,
      allowEarlyResolve: false,
      forbidStakedWitness: false,
    };
    const target = { chainId: 8453, resolver: SOCIAL, core: CORE, marketId: 1n, outcome: 1 };
    const voteWith = (signature: Hex): WitnessVoteTicket => ({
      chainId: 8453,
      resolver: SOCIAL,
      core: CORE,
      marketId: "1",
      outcome: 1,
      signer: W1,
      signature,
    });

    expect(aggregateWitnessVotes(config, target, [voteWith("0x1" as Hex)])).toBeNull();
    expect(aggregateWitnessVotes(config, target, [voteWith("0x" as Hex)])).toBeNull();
    expect(aggregateWitnessVotes(config, target, [voteWith("0x1234" as Hex)])).toEqual({
      outcome: 1,
      signers: [W1],
      signatures: ["0x1234"],
    });
  });
});

describe("on-chain compatible signature verification", () => {
  const ACCOUNT_KEY =
    "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d" as const;
  const account = privateKeyToAccount(ACCOUNT_KEY);
  const voteParams = {
    chainId: 8453,
    resolverAddress: SOCIAL,
    coreAddress: CORE,
    marketId: 7n,
    outcome: 1,
  };
  const digest = hashWitnessVoteTypedData(voteParams);
  const typed = buildWitnessVoteTypedData(voteParams);

  const makeWrapped = (innerSignature: Hex) => {
    const body = encodeAbiParameters(
      [{ type: "address" }, { type: "bytes" }, { type: "bytes" }],
      [addr("9a"), "0x12345678" as Hex, innerSignature],
    );
    return `${body}${ERC6492_MAGIC_BYTES.slice(2)}` as Hex;
  };

  const makeClient = (options: {
    bytecode?: Hex;
    isValidSignature?: (call: any) => Promise<Hex>;
  }): { client: PublicClient; calls: any[] } => {
    const calls: any[] = [];
    const client = {
      getBytecode: async () => options.bytecode,
      readContract: async (call: any) => {
        calls.push(call);
        if (!options.isValidSignature) throw new Error("unexpected readContract");
        return options.isValidSignature(call);
      },
    } as unknown as PublicClient;
    return { client, calls };
  };

  const malleate = (signature: Hex): Hex => {
    const raw = signature.slice(2);
    const r = raw.slice(0, 64);
    const s = BigInt(`0x${raw.slice(64, 128)}`);
    const v = Number.parseInt(raw.slice(128, 130), 16);
    const highS = SECP256K1_N - s;
    const flippedV = v === 27 ? 28 : 27;
    return `0x${r}${highS.toString(16).padStart(64, "0")}${flippedV
      .toString(16)
      .padStart(2, "0")}` as Hex;
  };

  it("accepts a canonical low-s EOA signature and rejects the malleated high-s copy", async () => {
    const signature = await account.signTypedData({
      domain: typed.domain,
      types: typed.types,
      primaryType: typed.primaryType,
      message: typed.message,
    });
    expect(signature.length).toBe(132);
    expect(isValidLowSEcdsaSignatureShape(signature)).toBe(true);

    const { client } = makeClient({ bytecode: undefined });
    const valid = await verifyOnChainCompatibleTypedSignature({
      publicClient: client,
      signer: account.address,
      digest,
      signature,
    });
    expect(valid).toEqual({
      valid: true,
      unwrappedSignature: signature,
      undeployedErc6492: false,
    });

    const highS = malleate(signature);
    expect(highS).not.toBe(signature);
    expect(isValidLowSEcdsaSignatureShape(highS)).toBe(false);
    const malleated = await verifyOnChainCompatibleTypedSignature({
      publicClient: client,
      signer: account.address,
      digest,
      signature: highS,
    });
    expect(malleated).toEqual({
      valid: false,
      unwrappedSignature: highS,
      undeployedErc6492: false,
    });

    // 64-byte compact signatures and non-{27,28} v values are rejected as well.
    expect(isValidLowSEcdsaSignatureShape(signature.slice(0, 130) as Hex)).toBe(false);
    expect(isValidLowSEcdsaSignatureShape(`${signature.slice(0, 130)}01` as Hex)).toBe(false);
  });

  it("rejects undeployed ERC-6492 signatures and unwraps deployed ERC-1271 signatures", async () => {
    const innerSig = `0x${"ab".repeat(65)}` as Hex;
    const wrapped = makeWrapped(innerSig);

    const undeployed = makeClient({ bytecode: undefined });
    const undeployedResult = await verifyOnChainCompatibleTypedSignature({
      publicClient: undeployed.client,
      signer: account.address,
      digest,
      signature: wrapped,
    });
    expect(undeployedResult).toEqual({
      valid: false,
      unwrappedSignature: wrapped,
      undeployedErc6492: true,
    });
    expect(undeployed.calls).toHaveLength(0);

    const smartSigner = addr("9b");
    let returnValue: Hex = "0x1626ba7e";
    const smart = makeClient({
      bytecode: "0x6080",
      isValidSignature: async () => returnValue,
    });
    const smartResult = await verifyOnChainCompatibleTypedSignature({
      publicClient: smart.client,
      signer: smartSigner,
      digest,
      signature: wrapped,
    });
    expect(smartResult).toEqual({
      valid: true,
      unwrappedSignature: innerSig,
      undeployedErc6492: false,
    });
    expect(smart.calls).toHaveLength(1);
    expect(smart.calls[0].address).toBe(smartSigner);
    expect(smart.calls[0].functionName).toBe("isValidSignature");
    expect(smart.calls[0].args).toEqual([digest, innerSig]);

    returnValue = "0xffffffff";
    const invalidSmart = await verifyOnChainCompatibleTypedSignature({
      publicClient: smart.client,
      signer: smartSigner,
      digest,
      signature: wrapped,
    });
    expect(invalidSmart).toEqual({
      valid: false,
      unwrappedSignature: innerSig,
      undeployedErc6492: false,
    });
  });

  it("requires the exact 32-byte zero-padded IERC1271 magic return value from raw calls", async () => {
    const smartSigner = addr("9c");
    const innerSig = `0x${"ab".repeat(65)}` as Hex;
    let returnData: Hex = `0x1626ba7effffffffffffffffffffffffffffffffffffffffffffffffffffffff` as Hex;
    const calls: any[] = [];
    const client = {
      getBytecode: async () => "0x6080",
      call: async (call: any) => {
        calls.push(call);
        return { data: returnData };
      },
    } as unknown as PublicClient;

    const dirty = await verifyOnChainCompatibleTypedSignature({
      publicClient: client,
      signer: smartSigner,
      digest,
      signature: innerSig,
    });
    expect(dirty).toEqual({
      valid: false,
      unwrappedSignature: innerSig,
      undeployedErc6492: false,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].to).toBe(smartSigner);
    expect(calls[0].data.toLowerCase().startsWith("0x1626ba7e")).toBe(true);

    returnData = "0x1626ba7e";
    const shortReturn = await verifyOnChainCompatibleTypedSignature({
      publicClient: client,
      signer: smartSigner,
      digest,
      signature: innerSig,
    });
    expect(shortReturn.valid).toBe(false);

    returnData = `0x1626ba7e${"0".repeat(56)}` as Hex;
    const exact = await verifyOnChainCompatibleTypedSignature({
      publicClient: client,
      signer: smartSigner,
      digest,
      signature: innerSig,
    });
    expect(exact).toEqual({
      valid: true,
      unwrappedSignature: innerSig,
      undeployedErc6492: false,
    });
  });
});

describe("unified market deep links", () => {
  const payload = "eyJ2IjoxLCJ0aXRsZSI6IlRlc3QifQ";

  it("round-trips the canonical query schema with all optional fields", () => {
    const query = buildMarketQuery({
      chainId: 8453,
      kind: "pool",
      contract: POOL,
      id: 42n,
      payload,
      inviteBettor: W2,
      inviteDeadline: 1_900_000_000n,
      inviteSig: "0xdeadbeef",
    });

    expect(query).toContain("chain=8453");
    expect(query).toContain("kind=pool");
    expect(query).not.toContain("mode=");
    expect(query).not.toContain("type=");

    const parsed = parseMarketQuery(new URLSearchParams(query));
    expect(parsed).toEqual({
      chainId: 8453,
      kind: "pool",
      contract: POOL,
      id: 42n,
      payload,
      inviteBettor: W2,
      inviteDeadline: 1_900_000_000n,
      inviteSig: "0xdeadbeef",
    });
    expect(parseMarketQuery(`?${query}`)).toEqual(parsed);
    expect(parseMarketQuery(query)).toEqual(parsed);
  });

  it("rejects malformed, legacy, and incomplete queries", () => {
    expect(parseMarketQuery("?mode=core&type=core&chain=8453&contract=" + CORE + "&id=1")).toBeNull();
    expect(parseMarketQuery("?chain=8453&kind=bet&contract=" + CORE + "&id=1")).toBeNull();
    expect(parseMarketQuery("?chain=abc&kind=core&contract=" + CORE + "&id=1")).toBeNull();
    expect(parseMarketQuery("?chain=8453&kind=core&contract=0x0000000000000000000000000000000000000000&id=1")).toBeNull();
    expect(
      parseMarketQuery(
        "?chain=8453&kind=core&contract=0x787bc77F1700DCE0f8c1581c18A12d3153D1b150&id=1",
      ),
    ).toBeNull();
    expect(parseMarketQuery("?chain=8453&kind=core&contract=" + CORE + "&id=-1")).toBeNull();
    expect(parseMarketQuery("?chain=8453&kind=core&contract=" + CORE + "&id=1&inviteSig=0xzz")).toBeNull();
    expect(parseMarketQuery("")).toBeNull();

    expect(() =>
      buildMarketQuery({ chainId: 0, kind: "core", contract: CORE, id: 1n }),
    ).toThrow();
    expect(() =>
      buildMarketQuery({ chainId: 8453, kind: "core", contract: CORE, id: 1n, payload: "not base64+url" }),
    ).toThrow();
  });

  it("produces stable storage keys per chain, kind, contract, and id", () => {
    const ref: MarketRef = { chainId: 8453, kind: "core", contract: CORE, id: 3n };
    const lowerRef: MarketRef = { ...ref, contract: CORE.toLowerCase() as Address };
    expect(marketStorageKey(ref)).toBe(marketStorageKey(lowerRef));
    expect(marketStorageKey(ref)).toBe(`8453:core:${CORE.toLowerCase()}:3`);
    expect(marketStorageKey({ ...ref, kind: "pool" })).not.toBe(marketStorageKey(ref));
    expect(marketStorageKey({ ...ref, id: 4n })).not.toBe(marketStorageKey(ref));
    expect(marketStorageKey({ ...ref, chainId: 10 })).not.toBe(marketStorageKey(ref));
  });
});

describe("TermsEnvelopeV1 raw-byte termsHash integrity", () => {
  it("sanitizes bidi/zero-width text and normalizes to NFC", () => {
    expect(sanitizeDisplayText("\u202EHello\u200B\u2066World\u2069\uFEFF")).toBe("HelloWorld");
    expect(sanitizeDisplayText("Cafe\u0301")).toBe("Caf\u00e9");
    expect(sanitizeDisplayText("\u061C\u200E\u200F\u200C\u200D\u202A\u202B\u202C\u202D\u2067\u2068x")).toBe("x");
  });

  it("encodes canonical JSON bytes as base64url and hashes exact raw bytes", () => {
    const envelope: TermsEnvelopeV1 = {
      v: 1,
      title: "Cafe\u0301 \u202Eresolution",
      description: "Resolves YES if BTC \u2265 100k",
      outcomes: ["YES", "NO"],
    };
    const encoded = encodeTermsPayload(envelope);
    expect(encoded.envelope).toEqual({
      v: 1,
      title: "Caf\u00e9 resolution",
      description: "Resolves YES if BTC \u2265 100k",
      outcomes: ["YES", "NO"],
    });
    expect(encoded.payload).toMatch(/^[A-Za-z0-9_-]+$/);

    const rawBytes = Buffer.from(encoded.payload, "base64url");
    const rawJson = rawBytes.toString("utf8");
    expect(rawJson).toBe(
      '{"v":1,"title":"Caf\u00e9 resolution","description":"Resolves YES if BTC \u2265 100k","outcomes":["YES","NO"]}',
    );
    expect(keccak256(rawBytes)).toBe(encoded.termsHash);

    const nfcEncoded = encodeTermsPayload({
      v: 1,
      title: "Caf\u00e9 resolution",
      description: "Resolves YES if BTC \u2265 100k",
      outcomes: ["YES", "NO"],
    });
    expect(nfcEncoded).toEqual(encoded);

    for (let length = 0; length < 40; length += 1) {
      const roundTrip = encodeTermsPayload({ v: 1, title: "x".repeat(length) });
      const verified = verifyTermsPayload(roundTrip.payload, roundTrip.termsHash);
      expect(verified.status).toBe("verified");
      expect(verified.envelope?.title).toBe("x".repeat(length));
      expect(Buffer.from(roundTrip.payload, "base64url").toString("base64url")).toBe(
        roundTrip.payload,
      );
    }
  });

  it("verifies verified, mismatch, uncommitted, and missing-payload states", () => {
    const envelope: TermsEnvelopeV1 = { v: 1, title: "Rule", description: "Details" };
    const encoded = encodeTermsPayload(envelope);

    expect(verifyTermsPayload(encoded.payload, encoded.termsHash)).toEqual({
      status: "verified",
      computedHash: encoded.termsHash,
      envelope,
    });

    const tampered = encodeTermsPayload({ v: 1, title: "Tampered", description: "Details" });
    const mismatch = verifyTermsPayload(tampered.payload, encoded.termsHash);
    expect(mismatch.status).toBe("mismatch");
    expect(mismatch.computedHash).toBe(tampered.termsHash);
    expect(mismatch.envelope).toEqual({ v: 1, title: "Tampered", description: "Details" });

    expect(verifyTermsPayload(encoded.payload, zeroHash)).toEqual({
      status: "uncommitted",
      envelope,
    });
    expect(verifyTermsPayload(null, zeroHash)).toEqual({
      status: "uncommitted",
      envelope: null,
    });
    expect(verifyTermsPayload(undefined, encoded.termsHash)).toEqual({
      status: "missing-payload",
      envelope: null,
    });
    expect(verifyTermsPayload("", encoded.termsHash)).toEqual({
      status: "missing-payload",
      envelope: null,
    });
    expect(verifyTermsPayload("!!!not-base64!!!", encoded.termsHash)).toEqual({
      status: "mismatch",
      computedHash: null,
      envelope: null,
    });
  });

  it("hashes raw bytes before JSON.parse, rejecting NFC/NFD confusion", () => {
    const nfdJson = '{"v":1,"title":"Cafe\u0301"}';
    const rawBytes = new TextEncoder().encode(nfdJson);
    const rawPayload = Buffer.from(rawBytes).toString("base64url");
    const rawHash = keccak256(rawBytes);

    const result = verifyTermsPayload(rawPayload, rawHash);
    expect(result.status).toBe("verified");
    expect(result.computedHash).toBe(rawHash);
    expect(result.envelope?.title).toBe("Caf\u00e9");

    const nfcHash = encodeTermsPayload({ v: 1, title: "Caf\u00e9" }).termsHash;
    expect(rawHash).not.toBe(nfcHash);
    expect(verifyTermsPayload(rawPayload, nfcHash).status).toBe("mismatch");
  });

  it("derives non-spoofable Chainlink outcome labels for all modes and locales", () => {
    const configs: Record<string, ChainlinkConfig> = {
      EXPIRY_GTE: {
        priceFeed: W1,
        targetPrice: 100_000_000000n,
        mode: PRICE_MODE.EXPIRY_GTE,
        maxStaleness: 3600n,
        touchChallengeWindow: 0n,
      },
      EXPIRY_LTE: {
        priceFeed: W1,
        targetPrice: 100_000_000000n,
        mode: PRICE_MODE.EXPIRY_LTE,
        maxStaleness: 3600n,
        touchChallengeWindow: 0n,
      },
      TOUCH_GTE: {
        priceFeed: W1,
        targetPrice: 100_000_000000n,
        mode: PRICE_MODE.TOUCH_GTE,
        maxStaleness: 3600n,
        touchChallengeWindow: 3600n,
      },
      TOUCH_LTE: {
        priceFeed: W1,
        targetPrice: 100_000_000000n,
        mode: PRICE_MODE.TOUCH_LTE,
        maxStaleness: 3600n,
        touchChallengeWindow: 3600n,
      },
    };
    const enLabels = deriveChainlinkOutcomeLabels(configs.EXPIRY_GTE, 6, "BTC/USD", getDictionary("en"));
    expect(enLabels.outcome1).toContain("BTC/USD");
    expect(enLabels.outcome1).toContain("\u2265");
    expect(enLabels.outcome1).toContain("100000");
    expect(enLabels.outcome2).toContain("<");
    expect(enLabels.outcome1).not.toContain("{");

    const lte = deriveChainlinkOutcomeLabels(configs.EXPIRY_LTE, 6, "BTC/USD", getDictionary("en"));
    expect(lte.outcome1).toContain("\u2264");
    expect(lte.outcome2).toContain(">");

    const touchGte = deriveChainlinkOutcomeLabels(configs.TOUCH_GTE, 6, "BTC/USD", getDictionary("en"));
    expect(touchGte.outcome2.toLowerCase()).toContain("never");
    const touchLte = deriveChainlinkOutcomeLabels(configs.TOUCH_LTE, 6, "BTC/USD", getDictionary("en"));
    expect(touchLte.outcome1).toContain("\u2264");

    for (const locale of ["zh-CN", "zh-TW", "en", "ja", "ko"] as const) {
      const dict = getDictionary(locale);
      for (const config of Object.values(configs)) {
        const labels = deriveChainlinkOutcomeLabels(config, 6, "BTC/USD", dict);
        expect(labels.outcome1.length).toBeGreaterThan(0);
        expect(labels.outcome2.length).toBeGreaterThan(0);
        expect(labels.outcome1).not.toContain("{");
        expect(labels.outcome2).not.toContain("{");
        expect(labels.outcome1).not.toBe(labels.outcome2);
      }
    }
    expect(deriveChainlinkOutcomeLabels(configs.EXPIRY_GTE, 6, "BTC/USD", getDictionary("zh-CN")).outcome1).not.toBe(
      enLabels.outcome1,
    );
  });
});

describe("bigint math, uint80 phase helpers, Chainlink scanners", () => {
  it("parses and formats token amounts with exact arithmetic", () => {
    expect(parseTokenAmount("1.5", 6)).toBe(1_500_000n);
    expect(parseTokenAmount("0.000001", 6)).toBe(1n);
    expect(parseTokenAmount("0", 6)).toBe(0n);
    expect(parseTokenAmount(" 2.25 ", 6)).toBe(2_250_000n);
    expect(parseTokenAmount("", 6)).toBeNull();
    expect(parseTokenAmount("   ", 6)).toBeNull();
    expect(parseTokenAmount("1.1234567", 6)).toBeNull();
    expect(parseTokenAmount("1.0000000", 6)).toBe(1_000_000n);
    expect(parseTokenAmount("-1", 6)).toBeNull();
    expect(parseTokenAmount("abc", 6)).toBeNull();
    expect(parseTokenAmount("1e3", 6)).toBeNull();

    expect(formatTokenAmount(1_500_000n, 6)).toBe("1.5");
    expect(formatTokenAmount(1_000_000n, 6)).toBe("1");
    expect(formatTokenAmount(1_550_000n, 6, 1)).toBe("1.5");
    expect(formatTokenAmount(1_590_000n, 6, 2)).toBe("1.59");
    expect(formatTokenAmount(1_500_000n, 6, 0)).toBe("1");
  });

  it("computes 1v1 implied odds with bigint basis points", () => {
    const even = computeCoreImpliedOddsForTest(100n, 100n);
    expect(even.totalPot).toBe(200n);
    expect(even.makerMultiplierBps).toBe(20_000n);
    expect(even.takerMultiplierBps).toBe(20_000n);
    expect(even.makerWinProbabilityBps).toBe(5_000n);
    expect(even.takerWinProbabilityBps).toBe(5_000n);
    expect(even.makerMultiplier).toBe("2.00x");
    expect(even.makerWinProbability).toBe("50.00%");

    const skewed = computeCoreImpliedOddsForTest(100n, 300n);
    expect(skewed.makerMultiplierBps).toBe(40_000n);
    expect(skewed.takerMultiplierBps).toBe(13_333n);
    expect(skewed.makerWinProbabilityBps).toBe(2_500n);
    expect(skewed.takerWinProbabilityBps).toBe(7_500n);
    expect(skewed.makerMultiplier).toBe("4.00x");
    expect(skewed.takerMultiplier).toBe("1.33x");
    expect(skewed.makerWinProbability).toBe("25.00%");
    expect(skewed.takerWinProbability).toBe("75.00%");

    expect(() => computeCoreImpliedOddsForTest(0n, 10n)).toThrow();
  });

  it("computes pool projected payout with exact Solidity floor division", () => {
    const projected = computePoolProjectedPayoutForTest(50n, 100n, 300n, 1000n);
    expect(projected.payout).toBe(450n);
    expect(projected.multiplierBps).toBe(30_000n);
    expect(projected.shareBps).toBe(4_285n);

    const floorCase = computePoolProjectedPayoutForTest(1n, 0n, 2n, 3n);
    expect(floorCase.payout).toBe(1n);
    expect(floorCase.multiplierBps).toBe(10_000n);
    expect(floorCase.shareBps).toBe(3_333n);

    expect(computePoolProjectedPayoutForTest(0n, 0n, 0n, 0n)).toEqual({
      payout: 0n,
      multiplierBps: 0n,
      shareBps: 0n,
    });
  });

  it("splits and builds uint80 phase round ids without Number precision loss", () => {
    const roundId = (2n << 64n) | 1n;
    expect(roundId).toBe(36_893_488_147_419_103_233n);
    expect(splitPhaseRoundId(roundId)).toEqual({ phaseId: 2n, aggRoundId: 1n });
    expect(buildPhaseRoundId(2n, 1n)).toBe(roundId);

    const maxRoundId = (0xffffn << 64n) | ((1n << 64n) - 1n);
    expect(maxRoundId > BigInt(Number.MAX_SAFE_INTEGER)).toBe(true);
    expect(splitPhaseRoundId(maxRoundId)).toEqual({
      phaseId: 0xffffn,
      aggRoundId: (1n << 64n) - 1n,
    });
    expect(buildPhaseRoundId(0xffffn, (1n << 64n) - 1n)).toBe(maxRoundId);

    expect(() => buildPhaseRoundId(1n << 16n, 1n)).toThrow();
    expect(() => buildPhaseRoundId(1n, 1n << 64n)).toThrow();
    expect(() => splitPhaseRoundId(1n << 80n)).toThrow();
  });

  it("finds same-phase expiry anchors and handles latest-round Case A", async () => {
    const rounds = new Map<string, ChainlinkRoundData>();
    const add = (id: bigint, updatedAt: bigint, answer = 100n) =>
      rounds.set(id.toString(), { roundId: id, answer, updatedAt });
    for (let i = 1n; i <= 5n; i += 1n) add(i, i * 100n);

    const reader = async (id: bigint) => rounds.get(id.toString()) ?? null;
    const latest = rounds.get("5")!;

    const anchored = await findExpiryAnchorRound(reader, latest, 350n, 3600n, 400n);
    expect(anchored?.roundId).toBe(3n);
    expect(anchored?.nextRoundId).toBe(4n);
    expect(anchored?.isLatest).toBe(false);

    const exactBoundary = await findExpiryAnchorRound(reader, latest, 300n, 3600n, 400n);
    expect(exactBoundary?.roundId).toBe(3n);
    expect(exactBoundary?.nextRoundId).toBe(4n);

    const atLatestBeforeExpiry = await findExpiryAnchorRound(reader, rounds.get("3")!, 300n, 3600n, 301n);
    expect(atLatestBeforeExpiry?.roundId).toBe(3n);
    expect(atLatestBeforeExpiry?.nextRoundId).toBe(0n);
    expect(atLatestBeforeExpiry?.isLatest).toBe(true);

    expect(await findExpiryAnchorRound(reader, rounds.get("3")!, 300n, 3600n, 300n)).toBeNull();
    expect(await findExpiryAnchorRound(reader, rounds.get("3")!, 350n, 49n, 400n)).toBeNull();
    expect(await findExpiryAnchorRound(reader, latest, 350n, 3600n, 300n)).toBeNull();
  });

  it("finds cross-phase expiry anchors including phase 0 to phase 1", async () => {
    const rounds = new Map<string, ChainlinkRoundData>();
    const put = (id: bigint, updatedAt: bigint, answer = 100n) =>
      rounds.set(id.toString(), { roundId: id, answer, updatedAt });

    const p1r1 = buildPhaseRoundId(1n, 1n);
    const p1r2 = buildPhaseRoundId(1n, 2n);
    const p1r3 = buildPhaseRoundId(1n, 3n);
    const p2r1 = buildPhaseRoundId(2n, 1n);
    const p2r2 = buildPhaseRoundId(2n, 2n);
    put(p1r1, 100n);
    put(p1r2, 200n);
    put(p1r3, 300n);
    put(p2r1, 400n);
    put(p2r2, 500n);

    const reader = async (id: bigint) => rounds.get(id.toString()) ?? null;
    const anchor = await findExpiryAnchorRound(reader, p2r2, 350n, 3600n, 600n);
    expect(anchor?.roundId).toBe(p1r3);
    expect(anchor?.nextRoundId).toBe(p2r1);

    const midPhaseRounds = new Map<string, ChainlinkRoundData>();
    const putMid = (id: bigint, updatedAt: bigint) =>
      midPhaseRounds.set(id.toString(), { roundId: id, answer: 100n, updatedAt });
    putMid(buildPhaseRoundId(1n, 1n), 100n);
    putMid(buildPhaseRoundId(1n, 2n), 200n);
    putMid(buildPhaseRoundId(1n, 3n), 300n);
    putMid(buildPhaseRoundId(1n, 4n), 500n);
    putMid(buildPhaseRoundId(2n, 1n), 600n);
    const midReader = async (id: bigint) => midPhaseRounds.get(id.toString()) ?? null;
    const midAnchor = await findExpiryAnchorRound(
      midReader,
      buildPhaseRoundId(2n, 1n),
      350n,
      3600n,
      700n,
    );
    expect(midAnchor?.roundId).toBe(buildPhaseRoundId(1n, 3n));
    expect(midAnchor?.nextRoundId).toBe(buildPhaseRoundId(1n, 4n));

    const phaseZeroRounds = new Map<string, ChainlinkRoundData>();
    const putZero = (id: bigint, updatedAt: bigint) =>
      phaseZeroRounds.set(id.toString(), { roundId: id, answer: 100n, updatedAt });
    putZero(1n, 100n);
    putZero(2n, 200n);
    putZero(buildPhaseRoundId(1n, 1n), 300n);
    const zeroReader = async (id: bigint) => phaseZeroRounds.get(id.toString()) ?? null;
    const zeroAnchor = await findExpiryAnchorRound(
      zeroReader,
      buildPhaseRoundId(1n, 1n),
      250n,
      3600n,
      400n,
    );
    expect(zeroAnchor?.roundId).toBe(2n);
    expect(zeroAnchor?.nextRoundId).toBe(buildPhaseRoundId(1n, 1n));
  });

  it("scans touch rounds backwards within [observationStart, expiry] with bounds and abort support", async () => {
    const rounds = new Map<string, ChainlinkRoundData>();
    const put = (id: bigint, updatedAt: bigint, answer: bigint) =>
      rounds.set(id.toString(), { roundId: id, answer, updatedAt });
    put(1n, 50n, 100n);
    put(2n, 150n, 90n);
    put(3n, 250n, 120n);
    put(4n, 350n, 80n);
    put(5n, 400n, 130n);

    const reader = async (id: bigint) => rounds.get(id.toString()) ?? null;
    const latest = rounds.get("5")!;

    const touchGte = await scanTouchRound(reader, latest, 100n, 300n, 110n, 2);
    expect(touchGte?.roundId).toBe(3n);
    const touchLte = await scanTouchRound(reader, latest, 100n, 300n, 100n, 3);
    expect(touchLte?.roundId).toBe(2n);

    expect(await scanTouchRound(reader, latest, 310n, 340n, 110n, 2)).toBeNull();
    expect(await scanTouchRound(reader, latest, 100n, 300n, 500n, 2)).toBeNull();
    expect(await scanTouchRound(reader, latest, 100n, 300n, 110n, 2, 0)).toBeNull();
    // Fast-forwarding starts at the latest in-window round; with no touch in the
    // two-round budget the bounded scan is truncated and returns null.
    expect(await scanTouchRound(reader, latest, 100n, 300n, 130n, 2, 2)).toBeNull();
    await expect(scanTouchRound(reader, latest, 100n, 300n, 110n, 4 as 2)).rejects.toThrow();

    const controller = new AbortController();
    controller.abort();
    await expect(scanTouchRound(reader, latest, 100n, 300n, 110n, 2, 10, controller.signal)).rejects.toThrow();
  });

  it("fast-forwards past post-expiry rounds and finds an early touch within maxScan", async () => {
    expect(DEFAULT_MAX_TOUCH_SCAN).toBe(1024);

    const rounds = new Map<string, ChainlinkRoundData>();
    rounds.set("1", { roundId: 1n, answer: 100n, updatedAt: 100n });
    for (let i = 2n; i <= 501n; i += 1n) {
      rounds.set(i.toString(), { roundId: i, answer: 100n, updatedAt: 500n + (i - 1n) });
    }
    const reader = async (id: bigint) => rounds.get(id.toString()) ?? null;
    const latest = rounds.get("501")!;

    const outcome = await scanTouchRoundDetailed(reader, latest, 50n, 500n, 100n, 2, 10);
    expect(outcome).toEqual({
      status: "found",
      round: { roundId: 1n, answer: 100n, updatedAt: 100n },
      inspected: 1,
    });
    const matched = await scanTouchRound(reader, latest, 50n, 500n, 100n, 2, 10);
    expect(matched?.roundId).toBe(1n);
  });

  it("reports truncated touch scans instead of silently missing in-window rounds", async () => {
    const rounds = new Map<string, ChainlinkRoundData>();
    for (let i = 1n; i <= 5n; i += 1n) {
      rounds.set(i.toString(), { roundId: i, answer: 50n, updatedAt: i * 50n });
    }
    const reader = async (id: bigint) => rounds.get(id.toString()) ?? null;
    const latest = rounds.get("5")!;

    const truncated = await scanTouchRoundDetailed(reader, latest, 100n, 300n, 999n, 2, 2);
    expect(truncated).toEqual({ status: "truncated", inspected: 2, stoppedAtRoundId: 3n });
    expect(await scanTouchRound(reader, latest, 100n, 300n, 999n, 2, 2)).toBeNull();

    const zeroBudget = await scanTouchRoundDetailed(reader, latest, 100n, 300n, 999n, 2, 0);
    expect(zeroBudget).toEqual({ status: "truncated", inspected: 0, stoppedAtRoundId: 5n });
    expect(await scanTouchRound(reader, latest, 100n, 300n, 999n, 2, 0)).toBeNull();

    const exhausted = await scanTouchRoundDetailed(reader, latest, 100n, 300n, 999n, 2, 10);
    expect(exhausted).toEqual({ status: "not-found", inspected: 4 });
  });

  it("propagates RPC errors and honors AbortSignal in Chainlink scanners", async () => {
    const rounds = new Map<string, ChainlinkRoundData>();
    for (let i = 1n; i <= 5n; i += 1n) {
      rounds.set(i.toString(), { roundId: i, answer: 100n, updatedAt: i * 100n });
    }
    const latest = rounds.get("5")!;
    const reader = async (id: bigint) => rounds.get(id.toString()) ?? null;

    const outage = new Error("RPC timeout");
    const failingReader = async (): Promise<ChainlinkRoundData | null> => {
      throw outage;
    };
    await expect(scanTouchRoundDetailed(failingReader, latest, 100n, 300n, 110n, 2)).rejects.toThrow(
      "RPC timeout",
    );
    await expect(scanTouchRound(failingReader, latest, 100n, 300n, 110n, 2)).rejects.toThrow(
      "RPC timeout",
    );
    await expect(
      findExpiryAnchorRound(failingReader, latest, 350n, 3600n, 400n),
    ).rejects.toThrow("RPC timeout");

    const aborted = new AbortController();
    aborted.abort(new Error("aborted-before-anchor"));
    await expect(
      findExpiryAnchorRound(reader, latest, 350n, 3600n, 400n, aborted.signal),
    ).rejects.toThrow("aborted-before-anchor");
    await expect(
      scanTouchRoundDetailed(reader, latest, 100n, 300n, 110n, 2, 10, aborted.signal),
    ).rejects.toThrow("aborted-before-anchor");

    const midScan = new AbortController();
    let readCalls = 0;
    const abortingReader = async (id: bigint) => {
      readCalls += 1;
      if (readCalls === 2) midScan.abort(new Error("aborted-mid-anchor"));
      return rounds.get(id.toString()) ?? null;
    };
    await expect(
      findExpiryAnchorRound(abortingReader, latest, 350n, 3600n, 400n, midScan.signal),
    ).rejects.toThrow("aborted-mid-anchor");
    expect(readCalls).toBeLessThan(5);
  });

  it("scans touch rounds across a phase boundary backwards", async () => {
    const rounds = new Map<string, ChainlinkRoundData>();
    const put = (id: bigint, updatedAt: bigint, answer: bigint) =>
      rounds.set(id.toString(), { roundId: id, answer, updatedAt });
    put(buildPhaseRoundId(1n, 1n), 100n, 80n);
    put(buildPhaseRoundId(1n, 2n), 200n, 150n);
    put(buildPhaseRoundId(1n, 3n), 300n, 90n);
    put(buildPhaseRoundId(2n, 1n), 350n, 80n);

    const reader = async (id: bigint) => rounds.get(id.toString()) ?? null;
    const matched = await scanTouchRound(
      reader,
      buildPhaseRoundId(2n, 1n),
      100n,
      320n,
      140n,
      2,
    );
    expect(matched?.roundId).toBe(buildPhaseRoundId(1n, 2n));
    expect(matched?.answer).toBe(150n);
  });

  it("finds an expiry anchor above a missing round id hole in the intra-phase binary search", async () => {
    const rounds = new Map<string, ChainlinkRoundData>();
    for (let i = 1n; i <= 8n; i += 1n) {
      rounds.set(i.toString(), { roundId: i, answer: 100n, updatedAt: i * 10n });
    }
    // Round 9 is missing (a zero-round hole).
    rounds.set("10", { roundId: 10n, answer: 105n, updatedAt: 95n });
    rounds.set("11", { roundId: 11n, answer: 150n, updatedAt: 150n });
    const reader = async (id: bigint) => rounds.get(id.toString()) ?? null;

    const anchor = await findExpiryAnchorRound(reader, rounds.get("11")!, 100n, 3600n, 200n);
    expect(anchor?.roundId).toBe(10n);
    expect(anchor?.nextRoundId).toBe(11n);
    expect(anchor?.anchor.updatedAt).toBe(95n);

    const touch = await scanTouchRoundDetailed(reader, rounds.get("11")!, 0n, 100n, 105n, 2);
    expect(touch.status).toBe("found");
    if (touch.status === "found") {
      expect(touch.round.roundId).toBe(10n);
    }
  });

  it("finds cross-phase anchors and touch rounds across a missing round id", async () => {
    const rounds = new Map<string, ChainlinkRoundData>();
    const put = (id: bigint, updatedAt: bigint, answer: bigint) =>
      rounds.set(id.toString(), { roundId: id, answer, updatedAt });
    const p1r1 = buildPhaseRoundId(1n, 1n);
    const p1r3 = buildPhaseRoundId(1n, 3n);
    const p2r1 = buildPhaseRoundId(2n, 1n);
    put(p1r1, 100n, 2900n);
    // Phase 1 round 2 is missing (a hole) between round 1 and round 3.
    put(p1r3, 200n, 3100n);
    put(p2r1, 300n, 3200n);
    const reader = async (id: bigint) => rounds.get(id.toString()) ?? null;

    const anchor = await findExpiryAnchorRound(reader, p2r1, 250n, 3600n, 350n);
    expect(anchor?.roundId).toBe(p1r3);
    expect(anchor?.nextRoundId).toBe(p2r1);
    expect(anchor?.anchor.answer).toBe(3100n);

    const touch = await scanTouchRoundDetailed(reader, p2r1, 50n, 250n, 3000n, 2);
    expect(touch.status).toBe("found");
    if (touch.status === "found") {
      expect(touch.round.roundId).toBe(p1r3);
      expect(touch.round.answer).toBe(3100n);
    }
  });

  it("bounds upward hole probing when a feed has a huge missing-round gap", async () => {
    const rounds = new Map<string, ChainlinkRoundData>();
    const put = (id: bigint, updatedAt: bigint, answer = 100n) =>
      rounds.set(id.toString(), { roundId: id, answer, updatedAt });
    const p1r1 = buildPhaseRoundId(1n, 1n);
    const p1r2 = buildPhaseRoundId(1n, 2n);
    const p1Latest = buildPhaseRoundId(1n, 1_000_000n);
    put(p1r1, 100n, 100n);
    put(p1r2, 130n, 100n);
    put(p1Latest, 1_300n, 100n);

    let readCalls = 0;
    const reader = async (id: bigint) => {
      readCalls += 1;
      return rounds.get(id.toString()) ?? null;
    };

    const anchor = await findExpiryAnchorRound(
      reader,
      rounds.get(p1Latest.toString())!,
      120n,
      1000n,
      200n,
    );
    expect(anchor?.roundId).toBe(p1r1);
    expect(anchor?.nextRoundId).toBe(p1r2);
    expect(readCalls).toBeLessThanOrEqual(300);
  });

  it("skips missing round ids while walking backwards in touch scans", async () => {
    const rounds = new Map<string, ChainlinkRoundData>();
    rounds.set("1", { roundId: 1n, answer: 150n, updatedAt: 100n });
    // Round 2 is missing between round 3 and the touching round 1.
    rounds.set("3", { roundId: 3n, answer: 80n, updatedAt: 300n });
    const reader = async (id: bigint) => rounds.get(id.toString()) ?? null;

    const outcome = await scanTouchRoundDetailed(reader, rounds.get("3")!, 50n, 320n, 140n, 2);
    expect(outcome.status).toBe("found");
    if (outcome.status === "found") {
      expect(outcome.round.roundId).toBe(1n);
      expect(outcome.inspected).toBe(2);
    }
  });

  it("evaluates expiry and touch deadline buffers", () => {
    const day = 24n * 3600n;
    expect(evaluateDeadlineBuffer("expiry", 1000n, 0n, 1000n)).toBe("invalid");
    expect(evaluateDeadlineBuffer("expiry", 1000n, 0n, 1001n)).toBe("tight-buffer");
    expect(evaluateDeadlineBuffer("expiry", 1000n, 0n, 1000n + 2n * 3600n - 1n)).toBe("tight-buffer");
    expect(evaluateDeadlineBuffer("expiry", 1000n, 0n, 1000n + 2n * 3600n)).toBe("healthy");

    const expiry = 1000n;
    const window = 3600n;
    expect(evaluateDeadlineBuffer("touch", expiry, window, expiry + window - 1n)).toBe("invalid");
    expect(evaluateDeadlineBuffer("touch", expiry, window, expiry + window)).toBe("zero-buffer");
    expect(evaluateDeadlineBuffer("touch", expiry, window, expiry + window + 4n * 3600n - 1n)).toBe("tight-buffer");
    expect(evaluateDeadlineBuffer("touch", expiry, window, expiry + window + 4n * 3600n)).toBe("healthy");
    expect(evaluateDeadlineBuffer("touch", expiry, window, expiry + day)).toBe("healthy");
  });
});

describe("known Chainlink price feed checksums", () => {
  it("stores every curated feed with a valid EIP-55 checksummed address", () => {
    for (const [chainId, entries] of Object.entries(KNOWN_CHAINLINK_PRICE_FEEDS)) {
      expect(entries.length).toBeGreaterThan(0);
      for (const entry of entries) {
        expect(isAddress(entry.address), `${chainId}:${entry.pair}`).toBe(true);
        expect(getAddress(entry.address), `${chainId}:${entry.pair}`).toBe(entry.address);
      }
    }
  });
});

describe("chain config and deployment precedence", () => {
  it("lists all supported chains and resolves RPC URLs with env overrides", () => {
    expect(SUPPORTED_CHAINS.map((chain) => chain.id)).toEqual([
      8453, 42161, 10, 1, 84532, 421614, 11155420, 11155111, 31337,
    ]);
    expect(getSupportedChain(8453)?.name).toBe("Base");
    expect(getSupportedChain(1)?.name).toBe("Ethereum");
    expect(getSupportedChain(1)?.id).toBe(1);
    expect(getSupportedChain(31337)?.id).toBe(31337);
    expect(getSupportedChain(999999)).toBeUndefined();

    expect(getChainRpcUrl(8453, { NEXT_PUBLIC_RPC_URL_8453: "  https://rpc.example  " })).toBe(
      "https://rpc.example",
    );
    expect(getChainRpcUrl(8453, {})).toBe("https://mainnet.base.org");
    expect(getChainRpcUrl(1, { NEXT_PUBLIC_RPC_URL_1: "  https://eth.rpc.example  " })).toBe(
      "https://eth.rpc.example",
    );
    expect(getChainRpcUrl(1, {})).toMatch(/^https:\/\//);
    expect(getChainRpcUrl(31337, {})).toBe("http://127.0.0.1:8545");
    expect(() => getChainRpcUrl(999999, {})).toThrow();
  });

  it("resolves deployments with strict runtime > env > registry > unconfigured precedence", () => {
    const env = {
      NEXT_PUBLIC_OPENBET_CHAIN_ID: "8453",
      NEXT_PUBLIC_OPENBET_CORE_ADDRESS: CORE.toLowerCase(),
      NEXT_PUBLIC_OPENBET_POOL_ADDRESS: POOL.toLowerCase(),
      NEXT_PUBLIC_OPENBET_MULTISIG_RESOLVER_ADDRESS: SOCIAL.toLowerCase(),
      NEXT_PUBLIC_OPENBET_CHAINLINK_RESOLVER_ADDRESS: CHAINLINK.toLowerCase(),
    };

    const runtime = resolveDeployment(
      8453,
      {
        8453: {
          core: CORE.toLowerCase() as Address,
          pool: POOL,
          socialMultisigResolver: SOCIAL,
          chainlinkPriceResolver: CHAINLINK,
        },
      },
      env,
    );
    expect(runtime.source).toBe("runtime-override");
    expect(runtime.isCustomOverride).toBe(true);
    expect(runtime.contracts).toEqual({
      core: CORE,
      pool: POOL,
      socialMultisigResolver: SOCIAL,
      chainlinkPriceResolver: CHAINLINK,
    });

    const envResolved = resolveDeployment(
      8453,
      { 8453: { core: CORE, pool: POOL } },
      env,
    );
    expect(envResolved.source).toBe("env");
    expect(envResolved.isCustomOverride).toBe(false);
    expect(envResolved.contracts?.core).toBe(CORE);

    const invalidOverride = resolveDeployment(
      8453,
      {
        8453: {
          core: "0x0000000000000000000000000000000000000000",
          pool: POOL,
          socialMultisigResolver: SOCIAL,
          chainlinkPriceResolver: CHAINLINK,
        },
      },
      env,
    );
    expect(invalidOverride.source).toBe("env");

    const badChecksumSingleChainOverride = resolveDeployment(
      8453,
      {
        8453: {
          core: "0x787bc77F1700DCE0f8c1581c18A12d3153D1b150",
          pool: POOL,
          socialMultisigResolver: SOCIAL,
          chainlinkPriceResolver: CHAINLINK,
        },
      },
      {},
    );
    expect(badChecksumSingleChainOverride.source).toBe("unconfigured");

    // Chain A env vars must never leak onto Chain B.
    const noLeak = resolveDeployment(10, {}, env);
    expect(noLeak).toEqual({
      chainId: 10,
      contracts: null,
      source: "unconfigured",
      isCustomOverride: false,
    });
    expect("samples" in noLeak).toBe(false);

    const registry: DeploymentRegistry = {
      "10": {
        contracts: {
          core: CORE_B,
          pool: POOL_B,
          socialMultisigResolver: SOCIAL_B,
          chainlinkPriceResolver: CHAINLINK_B,
        },
        samples: { usdc: W4, weth: W5, ethUsdFeed: W1 },
      },
      "42161": {
        core: CORE,
        pool: POOL,
        socialMultisigResolver: SOCIAL,
        chainlinkPriceResolver: CHAINLINK,
      },
    };
    const fromRegistry = resolveDeployment(10, {}, env, registry);
    expect(fromRegistry.source).toBe("registry");
    expect(fromRegistry.contracts?.core).toBe(CORE_B);
    expect(fromRegistry.samples).toEqual({ usdc: W4, weth: W5, ethUsdFeed: W1 });

    const flatRegistry = resolveDeployment(42161, {}, env, registry);
    expect(flatRegistry.source).toBe("registry");
    expect(flatRegistry.isCustomOverride).toBe(false);
    expect(flatRegistry.contracts).toEqual({
      core: CORE,
      pool: POOL,
      socialMultisigResolver: SOCIAL,
      chainlinkPriceResolver: CHAINLINK,
    });
  });

  it("classifies canonical resolvers case-insensitively and rejects lookalikes", () => {
    const resolved = resolveDeployment(
      8453,
      {
        8453: {
          core: CORE,
          pool: POOL,
          socialMultisigResolver: SOCIAL,
          chainlinkPriceResolver: CHAINLINK,
        },
      },
      {},
    );
    expect(classifyResolver(SOCIAL, resolved)).toBe("social-multisig");
    expect(classifyResolver(SOCIAL.toLowerCase(), resolved)).toBe("social-multisig");
    expect(classifyResolver(CHAINLINK.toUpperCase(), resolved)).toBe("chainlink-price");
    expect(classifyResolver(W1, resolved)).toBe("custom-unknown");
    expect(classifyResolver(`${SOCIAL.slice(0, -1)}0`, resolved)).toBe("custom-unknown");
    expect(classifyResolver(SOCIAL, resolveDeployment(10, {}, {}))).toBe("custom-unknown");
    expect(classifyResolver(null, resolved)).toBe("custom-unknown");
  });

  it("verifies market contracts and classifies Chainlink price feeds", () => {
    const canonical = resolveDeployment(
      8453,
      {},
      {},
      {
        "8453": {
          contracts: {
            core: CORE,
            pool: POOL,
            socialMultisigResolver: SOCIAL,
            chainlinkPriceResolver: CHAINLINK,
          },
        },
      },
    );
    expect(verifyMarketContract("core", CORE, canonical)).toBe("canonical");
    expect(verifyMarketContract("pool", POOL.toLowerCase(), canonical)).toBe("canonical");
    expect(verifyMarketContract("core", POOL, canonical)).toBe("unverified-contract");
    expect(verifyMarketContract("core", "  ", canonical)).toBe("unverified-contract");
    expect(verifyMarketContract("core", CORE, resolveDeployment(10, {}, {}))).toBe(
      "unverified-contract",
    );

    const customOverride = resolveDeployment(
      8453,
      {
        8453: {
          core: CORE,
          pool: POOL,
          socialMultisigResolver: SOCIAL,
          chainlinkPriceResolver: CHAINLINK,
        },
      },
      {},
    );
    expect(verifyMarketContract("core", CORE, customOverride)).toBe("custom-override");
    expect(verifyMarketContract("pool", POOL, customOverride)).toBe("custom-override");

    expect(classifyPriceFeed(1, "0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419")).toEqual({
      verified: true,
      pair: "ETH / USD",
      source: "official",
    });
    expect(classifyPriceFeed(1, "0xf4030086522a5beea4988f8ca5b36dbc97bee88c")).toEqual({
      verified: true,
      pair: "BTC / USD",
      source: "official",
    });
    expect(classifyPriceFeed(8453, "0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70")).toEqual({
      verified: true,
      pair: "ETH / USD",
      source: "official",
    });
    expect(classifyPriceFeed(1, W1)).toEqual({ verified: false, pair: null, source: "unverified" });

    const registryWithSamples: DeploymentRegistry = {
      "10": {
        contracts: {
          core: CORE_B,
          pool: POOL_B,
          socialMultisigResolver: SOCIAL_B,
          chainlinkPriceResolver: CHAINLINK_B,
        },
        samples: { ethUsdFeed: W1 },
      },
    };
    const withSample = resolveDeployment(10, {}, {}, registryWithSamples);
    expect(classifyPriceFeed(10, W1, withSample)).toEqual({
      verified: true,
      pair: "ETH / USD",
      source: "deployment-sample",
    });
    expect(classifyPriceFeed(8453, W1, withSample)).toEqual({
      verified: false,
      pair: null,
      source: "unverified",
    });
    expect(
      classifyPriceFeed(
        10,
        W1,
        resolveDeployment(
          10,
          {
            10: {
              core: CORE_B,
              pool: POOL_B,
              socialMultisigResolver: SOCIAL_B,
              chainlinkPriceResolver: CHAINLINK_B,
            },
          },
          {},
        ),
      ),
    ).toEqual({ verified: false, pair: null, source: "unverified" });
  });
});

describe("context-aware localized error decoding", () => {
  const dict = getDictionary("en");

  it("maps InvalidStatus to BetStatus for core and PoolStatus for pool", () => {
    const encoded = encodeErrorResult({
      abi: OpenBetCoreABI,
      errorName: "InvalidStatus",
      args: [1, 2],
    });
    expect(encoded.slice(0, 10)).toBe("0xf924664d");

    const coreMessage = decodeOpenBetError({ data: encoded }, "core", dict);
    expect(coreMessage).toBe(
      formatTemplate(dict.errors.InvalidStatus, {
        expected: dict.core.status.OPEN,
        actual: dict.core.status.LOCKED,
      }),
    );
    expect(coreMessage).toContain("Locked");
    expect(coreMessage).not.toContain("Resolved");

    const poolMessage = decodeOpenBetError({ cause: { raw: encoded } }, "pool", dict);
    expect(poolMessage).toBe(
      formatTemplate(dict.errors.InvalidStatus, {
        expected: dict.pool.status.OPEN,
        actual: dict.pool.status.RESOLVED,
      }),
    );
    expect(poolMessage).toContain("Resolved");
    expect(poolMessage).not.toContain("Locked");

    const decodedObject = decodeOpenBetError(
      { data: { errorName: "InvalidStatus", args: [1n, 2n] } },
      "core",
      dict,
    );
    expect(decodedObject).toBe(coreMessage);
  });

  it("decodes resolver, Chainlink, and ERC-20 custom errors with localized templates", () => {
    const stale = encodeErrorResult({ abi: ChainlinkPriceResolverABI, errorName: "StalePrice" });
    expect(decodeOpenBetError({ data: stale }, "core", dict)).toBe(dict.errors.StalePrice);

    const staked = encodeErrorResult({
      abi: SocialMultisigResolverABI,
      errorName: "StakedWitnessForbidden",
      args: [W1],
    });
    const stakedMessage = decodeOpenBetError({ raw: staked }, "pool", dict);
    expect(stakedMessage).toMatch(/^Witness 0x[0-9a-fA-F]{40} has a stake/);

    const balance = encodeErrorResult({
      abi: IERC20ErrorsABI,
      errorName: "ERC20InsufficientBalance",
      args: [W2, 5n, 10n],
    });
    const balanceMessage = decodeOpenBetError({ error: { data: balance } }, "core", dict);
    expect(balanceMessage).toContain("5");
    expect(balanceMessage).toContain("10");
    expect(balanceMessage).toContain(getAddress(W2));
  });

  it("falls back to localized unknown errors without throwing", () => {
    expect(decodeOpenBetError(new Error("boom"), "core", dict)).toBe(
      formatTemplate(dict.errors.UnknownErrorWithDetail, { message: "boom" }),
    );
    expect(decodeOpenBetError("something broke", "pool", dict)).toBe(
      formatTemplate(dict.errors.UnknownErrorWithDetail, { message: "something broke" }),
    );
    expect(decodeOpenBetError(null, "core", dict)).toBe(dict.errors.UnknownError);
    expect(decodeOpenBetError({ data: "0xdeadbeef" }, "pool", dict)).toBe(dict.errors.UnknownError);
  });

  it("provides error messages in all five languages", () => {
    const encoded = encodeErrorResult({
      abi: OpenBetCoreABI,
      errorName: "ZeroAmount",
    });
    for (const locale of ["zh-CN", "zh-TW", "en", "ja", "ko"] as const) {
      const localized = decodeOpenBetError({ data: encoded }, "core", getDictionary(locale));
      expect(localized).toBe(getDictionary(locale).errors.ZeroAmount);
      expect(localized.length).toBeGreaterThan(0);
    }
  });
});


describe("v1.2 deployments, order deep links, chain family and social sharing", () => {
  const ORDER = addr("91");
  const ROUTER = addr("92");
  const SOLANA_PROGRAM = "Bet1111111111111111111111111111111111111111";
  const SOLANA_POOL_PDA = "93ZkegoCZ21W4mjcfyBH4yhTkWCumcN2kamGYotqmDiw";
  const SOLANA_BETTOR = "CktRuQ2mttgRGkXJtyksdKHjUdc2C4TgDzyB98oEzy8";

  it("accepts optional order and nativeRouter deployment addresses without breaking v1.0 fixtures", () => {
    const baseContracts = {
      core: CORE,
      pool: POOL,
      socialMultisigResolver: SOCIAL,
      chainlinkPriceResolver: CHAINLINK,
    };
    const env = {
      NEXT_PUBLIC_OPENBET_CHAIN_ID: "8453",
      NEXT_PUBLIC_OPENBET_CORE_ADDRESS: CORE,
      NEXT_PUBLIC_OPENBET_POOL_ADDRESS: POOL,
      NEXT_PUBLIC_OPENBET_MULTISIG_RESOLVER_ADDRESS: SOCIAL,
      NEXT_PUBLIC_OPENBET_CHAINLINK_RESOLVER_ADDRESS: CHAINLINK,
      NEXT_PUBLIC_OPENBET_ORDER_ADDRESS: ORDER,
      NEXT_PUBLIC_OPENBET_NATIVE_ROUTER_ADDRESS: ROUTER,
    };
    const resolved = resolveDeployment(8453, {}, env);
    expect(resolved.source).toBe("env");
    expect(resolved.contracts?.order).toBe(ORDER);
    expect(resolved.contracts?.nativeRouter).toBe(ROUTER);
    expect("optimisticBondResolver" in (resolved.contracts ?? {})).toBe(false);

    const legacy = resolveDeployment(
      8453,
      {},
      { ...env, NEXT_PUBLIC_OPENBET_ORDER_ADDRESS: "", NEXT_PUBLIC_OPENBET_NATIVE_ROUTER_ADDRESS: "" },
    );
    expect(legacy.contracts).toEqual(baseContracts);
    expect("order" in (legacy.contracts ?? {})).toBe(false);
    expect("nativeRouter" in (legacy.contracts ?? {})).toBe(false);

    const malformedOrder = resolveDeployment(
      8453,
      { 8453: { ...baseContracts, order: "0xnot-an-address" as Address } },
      {},
    );
    expect(malformedOrder.source).toBe("unconfigured");
    const malformedRouter = resolveDeployment(
      8453,
      { 8453: { ...baseContracts, nativeRouter: "0x" as Address } },
      {},
    );
    expect(malformedRouter.source).toBe("unconfigured");

    const registry: DeploymentRegistry = {
      "31337": {
        contracts: { ...baseContracts, order: ORDER, nativeRouter: ROUTER },
      },
    };
    const local = resolveDeployment(31337, {}, {}, registry);
    expect(local.contracts?.order).toBe(ORDER);
    expect(local.contracts?.nativeRouter).toBe(ROUTER);
  });

  it("round-trips order deep links on EVM and Solana and routes them to order views", () => {
    const evmQuery = buildMarketQuery({
      chainId: 8453,
      kind: "order",
      contract: ORDER,
      id: 11n,
      inviteBettor: W1,
      inviteDeadline: 1_900_000_000n,
      inviteSig: "0xdeadbeef",
    });
    expect(parseMarketQuery(evmQuery)).toEqual({
      chainId: 8453,
      kind: "order",
      contract: ORDER,
      id: 11n,
      inviteBettor: W1,
      inviteDeadline: 1_900_000_000n,
      inviteSig: "0xdeadbeef",
    });
    expect(marketStorageKey({ chainId: 8453, kind: "order", contract: ORDER, id: 11n })).toBe(
      `8453:order:${ORDER.toLowerCase()}:11`,
    );
    const evmRoute = resolveMarketRoute(evmQuery);
    expect(evmRoute.view).toBe("order-detail");
    if (evmRoute.view === "order-detail") {
      expect(evmRoute.market.kind).toBe("order");
      expect(evmRoute.market.id).toBe(11n);
    }
    expect(resolveMarketRoute("?view=order")).toEqual({ view: "order-desk" });

    const solQuery = buildSolanaMarketQuery({
      cluster: "devnet",
      kind: "order",
      program: SOLANA_PROGRAM,
      market: SOLANA_POOL_PDA,
      inviteBettor: SOLANA_BETTOR,
      inviteDeadline: 1_900_000_000n,
      inviteSig: "0x" + "ab".repeat(64),
    });
    const parsedSol = parseSolanaMarketQuery(solQuery);
    expect(parsedSol).toEqual({
      family: "solana",
      cluster: "devnet",
      kind: "order",
      program: SOLANA_PROGRAM,
      market: SOLANA_POOL_PDA,
      inviteBettor: SOLANA_BETTOR,
      inviteDeadline: 1_900_000_000n,
      inviteSig: "0x" + "ab".repeat(64),
    });
    const solRoute = resolveMarketRoute(`?family=solana&${solQuery.replace("family=solana&", "")}`);
    expect(solRoute.view).toBe("solana-order-detail");
    if (solRoute.view === "solana-order-detail") {
      expect(solRoute.market.kind).toBe("order");
    }
    expect(resolveMarketRoute("?family=solana&view=order")).toEqual({ view: "solana-order-desk" });
  });

  it("derives chain family fail-closed from family and family-specific keys", () => {
    expect(deriveChainFamilyFromQuery("?family=solana")).toBe("solana");
    expect(deriveChainFamilyFromQuery("?family=solana&view=order")).toBe("solana");
    expect(deriveChainFamilyFromQuery("family=evm")).toBe("evm");
    expect(deriveChainFamilyFromQuery("?chain=8453&kind=order&contract=" + ORDER + "&id=1")).toBe(
      "evm",
    );
    expect(deriveChainFamilyFromQuery("?family=solana&chain=8453")).toBeNull();
    expect(deriveChainFamilyFromQuery("?family=evm&cluster=devnet")).toBeNull();
    expect(deriveChainFamilyFromQuery("?chain=8453&cluster=devnet")).toBeNull();
    expect(deriveChainFamilyFromQuery("?family=bitcoin")).toBeNull();
    expect(deriveChainFamilyFromQuery("?view=core")).toBeNull();
    expect(
      deriveChainFamilyFromQuery(
        `?cluster=devnet&kind=order&program=${SOLANA_PROGRAM}&market=${SOLANA_POOL_PDA}`,
      ),
    ).toBeNull();
    expect(
      deriveChainFamilyFromQuery(
        `?family=solana&cluster=devnet&kind=order&program=${SOLANA_PROGRAM}&market=${SOLANA_POOL_PDA}`,
      ),
    ).toBe("solana");
  });

  it("strips private invite secrets from public social share URLs", () => {
    const rawQuery =
      `chain=8453&kind=order&contract=${ORDER}&id=11&payload=eyJ2IjoxLCJ0aXRsZSI6IlRlc3QifQ` +
      `&inviteBettor=${W1}&inviteDeadline=1900000000&inviteSig=0xdeadbeef`;
    const params = new URLSearchParams(rawQuery);
    const stripped = stripInviteSecretsFromQuery(params);
    expect(stripped).toBe(
      `chain=8453&kind=order&contract=${ORDER}&id=11&payload=eyJ2IjoxLCJ0aXRsZSI6IlRlc3QifQ`,
    );
    expect(params.has("inviteSig")).toBe(true);
    expect(stripInviteSecretsFromQuery(`?${rawQuery}`)).toBe(stripped);

    const shareUrl = buildSocialShareUrl("https://companion.example/", rawQuery);
    expect(shareUrl).toBe(`https://companion.example/v1/share?${stripped}`);
    expect(shareUrl).not.toContain("inviteSig");
    expect(shareUrl).not.toContain("inviteBettor");
    expect(shareUrl).not.toContain("inviteDeadline");
    expect(buildSocialShareUrl("https://companion.example", "inviteSig=0xdeadbeef")).toBe(
      "https://companion.example/v1/share",
    );
    expect(() => buildSocialShareUrl("   ", rawQuery)).toThrow(RangeError);
  });
});

describe("v1.2 OrderInvite EIP-712, tickets and signature verification", () => {
  const ORDER = addr("93");
  const account = privateKeyToAccount(
    "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  );

  it("matches the Solidity OrderInvite digest", () => {
    const params = {
      chainId: 8453,
      orderAddress: ORDER,
      orderId: 17n,
      filler: W2,
      deadline: 1_900_000_000n,
    };
    const typed = buildOrderInviteTypedData(params);
    expect(typed.domain).toEqual({
      name: "OpenBetOrder",
      version: "1",
      chainId: 8453,
      verifyingContract: ORDER,
    });
    expect(typed.primaryType).toBe("OrderInvite");
    const structHash = keccak256(
      encodeAbiParameters(
        [{ type: "bytes32" }, { type: "uint256" }, { type: "address" }, { type: "uint256" }],
        [
          keccak256(toBytes("OrderInvite(uint256 orderId,address filler,uint256 deadline)")),
          params.orderId,
          params.filler,
          params.deadline,
        ],
      ),
    );
    const expected = expectedDigest({
      domainName: "OpenBetOrder",
      chainId: params.chainId,
      verifyingContract: ORDER,
      typeString: "OrderInvite(uint256 orderId,address filler,uint256 deadline)",
      structHash,
    });
    expect(hashOrderInviteTypedData(params)).toBe(expected);
    expect(hashOrderInviteTypedData({ ...params, filler: W3 })).not.toBe(expected);
    expect(hashOrderInviteTypedData({ ...params, orderAddress: CORE })).not.toBe(expected);
  });

  it("serializes, parses and verifies EOA/ERC-1271/ERC-6492 OrderInvite tickets", async () => {
    const typed = buildOrderInviteTypedData({
      chainId: 8453,
      orderAddress: ORDER,
      orderId: 17n,
      filler: W2,
      deadline: 1_900_000_000n,
    });
    const signature = await account.signTypedData({
      domain: typed.domain,
      types: typed.types,
      primaryType: typed.primaryType,
      message: typed.message,
    });
    const ticket: OrderInviteTicketV1 = {
      type: "openbet-evm-order-invite-v1",
      chainId: 8453,
      orderAddress: ORDER,
      orderId: "17",
      filler: W2,
      deadline: "1900000000",
      gateSigner: account.address,
      signature,
    };
    const json = serializeOrderInviteTicket(ticket);
    expect(parseOrderInviteTicket(json)).toEqual(ticket);
    expect(() =>
      serializeOrderInviteTicket({ ...ticket, type: "bad" as OrderInviteTicketV1["type"] }),
    ).toThrow();
    expect(() => serializeOrderInviteTicket({ ...ticket, signature: "0x123" as Hex })).toThrow();
    expect(() =>
      parseOrderInviteTicket(JSON.stringify({ ...ticket, orderId: "not-a-number" })),
    ).toThrow();
    expect(() =>
      parseOrderInviteTicket(JSON.stringify({ ...ticket, type: "other" })),
    ).toThrow();

    const eoaClient = { getBytecode: async () => undefined } as unknown as PublicClient;
    const valid = await verifyOrderInviteSignature({ publicClient: eoaClient, ticket });
    expect(valid).toEqual({ valid: true, unwrappedSignature: signature, undeployedErc6492: false });
    const wrongFiller = await verifyOrderInviteSignature({
      publicClient: eoaClient,
      ticket: { ...ticket, filler: W3 },
    });
    expect(wrongFiller.valid).toBe(false);

    const direct = await verifyOrderInviteSignature({
      publicClient: eoaClient,
      chainId: 8453,
      orderAddress: ORDER,
      orderId: 17n,
      filler: W2,
      deadline: 1_900_000_000n,
      gateSigner: account.address,
      signature,
    });
    expect(direct.valid).toBe(true);

    const innerSig = `0x${"ab".repeat(65)}` as Hex;
    const wrapped = `${encodeAbiParameters(
      [{ type: "address" }, { type: "bytes" }, { type: "bytes" }],
      [addr("9a"), "0x12345678" as Hex, innerSig],
    )}${ERC6492_MAGIC_BYTES.slice(2)}` as Hex;
    const undeployed = await verifyOrderInviteSignature({
      publicClient: eoaClient,
      ticket: { ...ticket, signature: wrapped },
    });
    expect(undeployed.valid).toBe(false);
    expect(undeployed.undeployedErc6492).toBe(true);

    const smartClient = {
      getBytecode: async () => "0x6080",
      call: async () => ({ data: `0x1626ba7e${"0".repeat(56)}` as Hex }),
    } as unknown as PublicClient;
    const smart = await verifyOrderInviteSignature({
      publicClient: smartClient,
      ticket: { ...ticket, signature: innerSig },
    });
    expect(smart.valid).toBe(true);
  });
});

describe("v1.2 dynamic EIP-2612 permit discovery and signature splitting", () => {
  const TOKEN = addr("94");
  const OWNER = addr("41");
  const SPENDER = addr("42");
  const chainId = 8453;
  const account = privateKeyToAccount(
    "0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba",
  );

  function domainSeparator(name: string, version: string, token: Address = TOKEN): Hex {
    const typehash = keccak256(
      toBytes("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
    );
    return keccak256(
      encodeAbiParameters(
        [
          { type: "bytes32" },
          { type: "bytes32" },
          { type: "bytes32" },
          { type: "uint256" },
          { type: "address" },
        ],
        [
          typehash,
          keccak256(toBytes(name)),
          keccak256(toBytes(version)),
          BigInt(chainId),
          token,
        ],
      ),
    );
  }

  function makeClient(handlers: Record<string, () => unknown>): PublicClient {
    return {
      readContract: async ({ functionName }: { functionName: string }) => {
        const handler = handlers[functionName];
        if (!handler) throw new Error(`unsupported ${functionName}`);
        return handler();
      },
    } as unknown as PublicClient;
  }

  it("declares the canonical ERC-5267 eip712Domain() selector matching OpenBetOrderABI", () => {
    const domainEntry = EIP5267_DOMAIN_ABI[0];
    expect(domainEntry.name).toBe("eip712Domain");
    expect(toFunctionSelector(domainEntry)).toBe("0x84b0196e");
    const orderDomainEntry = OpenBetOrderABI.find(
      (entry) => entry.type === "function" && entry.name === "eip712Domain",
    );
    expect(orderDomainEntry).toBeDefined();
    expect(toFunctionSelector(orderDomainEntry!)).toBe("0x84b0196e");
    expect(
      encodeFunctionData({
        abi: EIP5267_DOMAIN_ABI,
        functionName: "eip712Domain",
      }),
    ).toBe(
      encodeFunctionData({
        abi: OpenBetOrderABI,
        functionName: "eip712Domain",
      }),
    );
  });

  it("prefers EIP-5267 domains and verifies the on-chain domain separator", async () => {
    const client = makeClient({
      DOMAIN_SEPARATOR: () => domainSeparator("USD Coin", "2"),
      nonces: () => 7n,
      eip712Domain: () => ({
        fields: "0x0f",
        name: "USD Coin",
        version: "2",
        chainId: BigInt(chainId),
        verifyingContract: TOKEN,
        salt: zeroHash,
        extensions: [],
      }),
    });
    const resolved = await resolveErc20PermitDomain({
      publicClient: client,
      tokenAddress: TOKEN,
      owner: OWNER,
      chainId,
    });
    expect(resolved).toEqual({
      tokenAddress: TOKEN,
      chainId,
      name: "USD Coin",
      version: "2",
      nonce: 7n,
      domainSeparator: domainSeparator("USD Coin", "2"),
    });
  });

  it("falls back to name() with version 2 when version() reverts or mismatches", async () => {
    const clientNoVersion = makeClient({
      DOMAIN_SEPARATOR: () => domainSeparator("USD Coin", "2"),
      nonces: () => 0n,
      name: () => "USD Coin",
    });
    const resolvedNoVersion = await resolveErc20PermitDomain({
      publicClient: clientNoVersion,
      tokenAddress: TOKEN,
      owner: OWNER,
      chainId,
    });
    expect(resolvedNoVersion?.version).toBe("2");
    expect(resolvedNoVersion?.name).toBe("USD Coin");

    const clientWrongVersion = makeClient({
      DOMAIN_SEPARATOR: () => domainSeparator("USD Coin", "2"),
      nonces: () => 3n,
      name: () => "USD Coin",
      version: () => "1",
    });
    const resolvedWrongVersion = await resolveErc20PermitDomain({
      publicClient: clientWrongVersion,
      tokenAddress: TOKEN,
      owner: OWNER,
      chainId,
    });
    expect(resolvedWrongVersion?.version).toBe("2");
    expect(resolvedWrongVersion?.nonce).toBe(3n);

    const clientVersion = makeClient({
      DOMAIN_SEPARATOR: () => domainSeparator("LocalDevERC20", "2"),
      nonces: () => 1n,
      name: () => "LocalDevERC20",
      version: () => "2",
    });
    const resolvedVersion = await resolveErc20PermitDomain({
      publicClient: clientVersion,
      tokenAddress: TOKEN,
      owner: OWNER,
      chainId,
    });
    expect(resolvedVersion?.version).toBe("2");
  });

  it("returns null for tokens without EIP-2612 or with non-standard/salt domains", async () => {
    const noPermit = makeClient({
      DOMAIN_SEPARATOR: () => {
        throw new Error("missing");
      },
      nonces: () => {
        throw new Error("missing");
      },
    });
    expect(
      await resolveErc20PermitDomain({
        publicClient: noPermit,
        tokenAddress: TOKEN,
        owner: OWNER,
        chainId,
      }),
    ).toBeNull();

    const noNonces = makeClient({
      DOMAIN_SEPARATOR: () => domainSeparator("USD Coin", "2"),
      nonces: () => {
        throw new Error("missing");
      },
    });
    expect(
      await resolveErc20PermitDomain({
        publicClient: noNonces,
        tokenAddress: TOKEN,
        owner: OWNER,
        chainId,
      }),
    ).toBeNull();

    const saltBased = makeClient({
      DOMAIN_SEPARATOR: () => keccak256(toBytes("custom salt domain")),
      nonces: () => 0n,
      eip712Domain: () => {
        throw new Error("missing");
      },
      name: () => "Salt Token",
      version: () => "1",
    });
    expect(
      await resolveErc20PermitDomain({
        publicClient: saltBased,
        tokenAddress: TOKEN,
        owner: OWNER,
        chainId,
      }),
    ).toBeNull();
  });

  it("builds Permit typed data and splits canonical 65-byte signatures", async () => {
    const domain: ResolvedErc20PermitDomain = {
      tokenAddress: TOKEN,
      chainId,
      name: "USD Coin",
      version: "2",
      nonce: 5n,
      domainSeparator: domainSeparator("USD Coin", "2"),
    };
    const typed = buildErc20PermitTypedData({
      domain,
      owner: OWNER,
      spender: SPENDER,
      value: 1_000_000n,
      nonce: 5n,
      deadline: 1_900_000_000n,
    });
    expect(typed.domain).toEqual({
      name: "USD Coin",
      version: "2",
      chainId,
      verifyingContract: TOKEN,
    });
    expect(typed.primaryType).toBe("Permit");
    expect(typed.types.Permit.map((field) => `${field.name}:${field.type}`)).toEqual([
      "owner:address",
      "spender:address",
      "value:uint256",
      "nonce:uint256",
      "deadline:uint256",
    ]);
    expect(typed.message).toEqual({
      owner: OWNER,
      spender: SPENDER,
      value: 1_000_000n,
      nonce: 5n,
      deadline: 1_900_000_000n,
    });

    const signature = await account.signTypedData({
      domain: typed.domain,
      types: typed.types,
      primaryType: typed.primaryType,
      message: typed.message,
    });
    const split = splitPermitSignature(signature, 1_000_000n, 1_900_000_000n);
    expect(split).not.toBeNull();
    expect(split?.value).toBe(1_000_000n);
    expect(split?.deadline).toBe(1_900_000_000n);
    expect([27, 28]).toContain(split?.v);
    expect(split?.r).toBe(`0x${signature.slice(2, 66)}` as Hex);
    expect(split?.s).toBe(`0x${signature.slice(66, 130)}` as Hex);

    expect(splitPermitSignature("0x1234", 1n, 1n)).toBeNull();
    expect(splitPermitSignature(`0x${"ab".repeat(64)}`, 1n, 1n)).toBeNull();
    expect(splitPermitSignature(`0x${"ab".repeat(65)}`, 1n, 1n)).toBeNull();
  });
});

describe("v1.2 fixed-odds order math, error decoding and mobile wallets", () => {
  it("computes additive matched maker slices and tail-clamped minimum fills", () => {
    expect(computeOrderMatchedMakerSlice(1n, 4n, 2n)).toBe(2n);
    expect(computeOrderMatchedMakerSlice(1n, 3n, 2n)).toBe(1n);
    expect(computeOrderMatchedMakerSlice(0n, 4n, 2n)).toBe(0n);
    expect(() => computeOrderMatchedMakerSlice(1n, 4n, 0n)).toThrow(RangeError);

    expect(computeOrderEffectiveMinFill(0n, 10n)).toBe(0n);
    expect(computeOrderEffectiveMinFill(5n, 10n)).toBe(5n);
    expect(computeOrderEffectiveMinFill(15n, 10n)).toBe(10n);
    expect(computeOrderEffectiveMinFill(5n, 0n)).toBe(0n);
  });

  it("matches OpenBetOrder maker and filler payout formulas for every outcome", () => {
    const base = {
      totalMakerStake: 4n,
      matchedMakerStake: 2n,
      filledTakerStake: 2n,
      unmatchedWithdrawn: false,
    };
    expect(computeOrderMakerPayout({ ...base, finalOutcome: 0 })).toEqual({
      unmatchedComponent: 2n,
      matchedComponent: 2n,
      totalPayout: 4n,
    });
    expect(computeOrderMakerPayout({ ...base, finalOutcome: 1 })).toEqual({
      unmatchedComponent: 2n,
      matchedComponent: 4n,
      totalPayout: 6n,
    });
    expect(computeOrderMakerPayout({ ...base, finalOutcome: 2 })).toEqual({
      unmatchedComponent: 2n,
      matchedComponent: 0n,
      totalPayout: 2n,
    });
    expect(
      computeOrderMakerPayout({ ...base, finalOutcome: 0, unmatchedWithdrawn: true }),
    ).toEqual({ unmatchedComponent: 0n, matchedComponent: 2n, totalPayout: 2n });
    expect(
      computeOrderMakerPayout({ ...base, finalOutcome: 1, unmatchedWithdrawn: true }),
    ).toEqual({ unmatchedComponent: 0n, matchedComponent: 4n, totalPayout: 4n });
    expect(
      computeOrderMakerPayout({ ...base, finalOutcome: 2, unmatchedWithdrawn: true }),
    ).toEqual({ unmatchedComponent: 0n, matchedComponent: 0n, totalPayout: 0n });
    expect(() => computeOrderMakerPayout({ ...base, finalOutcome: 3 })).toThrow(RangeError);

    expect(computeOrderFillerPayout({ userFill: 1n, userMatchedMaker: 2n, finalOutcome: 0 })).toBe(
      1n,
    );
    expect(computeOrderFillerPayout({ userFill: 1n, userMatchedMaker: 2n, finalOutcome: 1 })).toBe(
      0n,
    );
    expect(computeOrderFillerPayout({ userFill: 1n, userMatchedMaker: 2n, finalOutcome: 2 })).toBe(
      3n,
    );
  });

  it("decodes OpenBetOrder and OpenBetNativeRouter errors with order status labels", () => {
    const dict = getDictionary("en");
    const statusError = encodeErrorResult({
      abi: OpenBetOrderABI,
      errorName: "InvalidStatus",
      args: [1, 2],
    });
    expect(decodeOpenBetError({ data: statusError }, "order", dict)).toBe(
      formatTemplate(dict.errors.InvalidStatus, {
        expected: dict.order.status.OPEN,
        actual: dict.order.status.CANCELLED,
      }),
    );
    const capacityError = encodeErrorResult({
      abi: OpenBetOrderABI,
      errorName: "OrderCapacityExceeded",
    });
    expect(decodeOpenBetError({ data: capacityError }, "order", dict)).toBe(
      dict.errors.OrderCapacityExceeded,
    );
    const routerError = encodeErrorResult({
      abi: OpenBetNativeRouterABI,
      errorName: "RouterMismatch",
    });
    expect(decodeOpenBetError({ data: routerError }, "core", dict)).toBe(dict.errors.RouterMismatch);
    const permitError = encodeErrorResult({
      abi: OpenBetNativeRouterABI,
      errorName: "InvalidPermitAmount",
    });
    expect(decodeOpenBetError({ data: permitError }, "order", dict)).toBe(
      dict.errors.InvalidPermitAmount,
    );
  });

  it("builds strictly validated EVM and Solana mobile wallet deep links", () => {
    expect(isMobileUserAgent("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile/15E148")).toBe(true);
    expect(isMobileUserAgent("Mozilla/5.0 (Linux; Android 14; Pixel 8) Mobile Safari/537.36")).toBe(true);
    expect(isMobileUserAgent("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)")).toBe(false);
    expect(isMobileUserAgent("")).toBe(false);

    const dappUrl = "https://app.openbet.xyz/order?chain=8453&kind=order&contract=0x1&id=1";
    const evm = buildEvmMobileWalletDeepLinks(dappUrl);
    expect(evm.metamask).toBe(
      "https://metamask.app.link/dapp/app.openbet.xyz/order?chain=8453&kind=order&contract=0x1&id=1",
    );
    expect(evm.coinbase).toBe(
      `https://go.cb-w.com/dapp?cb_url=${encodeURIComponent(dappUrl)}`,
    );
    expect(evm.rainbow).toBe(`https://rnbwapp.com/dapp?url=${encodeURIComponent(dappUrl)}`);
    for (const bad of ["javascript:alert(1)", "data:text/html,<script>alert(1)</script>", "ftp://example.com", "/relative"]) {
      expect(() => buildEvmMobileWalletDeepLinks(bad)).toThrow(RangeError);
    }

    const sol = buildSolanaMobileWalletDeepLinks("https://app.openbet.xyz/order?family=solana");
    const origin = "https://app.openbet.xyz";
    expect(sol.phantom).toBe(
      `https://phantom.app/ul/browse/${encodeURIComponent("https://app.openbet.xyz/order?family=solana")}?ref=${encodeURIComponent(origin)}`,
    );
    expect(sol.solflare).toBe(
      `https://solflare.com/ul/v1/browse/${encodeURIComponent("https://app.openbet.xyz/order?family=solana")}?ref=${encodeURIComponent(origin)}`,
    );
    const customRef = buildSolanaMobileWalletDeepLinks("https://app.openbet.xyz/order", "https://ref.example/");
    expect(customRef.phantom).toContain(`ref=${encodeURIComponent("https://ref.example")}`);
    expect(() => buildSolanaMobileWalletDeepLinks("javascript:alert(1)")).toThrow(RangeError);
    expect(() =>
      buildSolanaMobileWalletDeepLinks("https://app.openbet.xyz/order", "javascript:alert(1)"),
    ).toThrow(RangeError);
  });
});
