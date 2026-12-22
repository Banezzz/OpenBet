import fs from "node:fs";

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  concat,
  decodeFunctionData,
  encodeAbiParameters,
  encodeErrorResult,
  getAddress,
  keccak256,
  toBytes,
  zeroHash,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";

import { IERC20MetadataABI } from "../abi/IERC20Metadata";
import { OptimisticBondResolverABI } from "../abi/OptimisticBondResolver";
import { readPublicEnv } from "../config/env";
import {
  classifyResolver,
  resolveDeployment,
  type DeploymentRegistry,
} from "../config/deployments";
import { dictionaries, formatTemplate, type Locale, type TranslationDictionary } from "../i18n";
import {
  getSupportedEvmTokens,
  getSupportedSolanaMints,
  isSupportedEvmToken,
  isSupportedSolanaMint,
  readOnChainSupportedEvmTokens,
  SOLANA_USDC_DEVNET_MINT,
  SOLANA_USDC_MAINNET_MINT,
  SOLANA_USDT_DEVNET_MINT,
  SOLANA_USDT_MAINNET_MINT,
} from "../config/tokens";
import {
  CANONICAL_WETH9_ADDRESSES,
  EvmBatchPendingTimeoutError,
  MAX_UINT128,
  MAX_TERMS_BYTES,
  MAX_ENTRIES,
  MIN_OPTIMISTIC_CHALLENGE_WINDOW,
  MIN_OPTIMISTIC_SETTLEMENT_BUFFER,
  TICKET_RELAY_KINDS,
  buildArbitrateDisputeTypedData,
  buildEvmTicketMarketKey,
  buildMarketQuery,
  buildSolanaMarketQuery,
  buildSolanaTicketMarketKey,
  cacheVerifiedTermsPayload,
  canUnwrapWethClaim,
  computeIpfsRawCidV1,
  decodeOpenBetError,
  decodeOptimisticConfig,
  detectEvmBatchCapabilities,
  encodeCanonicalTermsBytes,
  encodeOptimisticConfig,
  encodeTermsPayload,
  executeEvmBatchOrSequential,
  fetchTicketsFromRelay,
  getCachedTermsPayload,
  getCanonicalWeth9Address,
  hashArbitrateDisputeTypedData,
  isValidIpfsRawCidV1,
  optimisticResolverDomain,
  parseMarketQuery,
  parseOptimisticArbitrateTicket,
  parseSolanaMarketQuery,
  planEvmFundingCalls,
  publishTermsToCompanion,
  publishTicketToRelay,
  resolveTermsForMarket,
  resolveTermsFromRemote,
  serializeOptimisticArbitrateTicket,
  simulatePariMutuelSlippage,
  verifyOptimisticArbitrateSignature,
  waitForEvmBatchConfirmation,
  type OptimisticArbitrateTicket,
  type OptimisticConfig,
} from "../lib";

const addr = (byte: string): Address => getAddress(`0x${byte.repeat(20)}`);

const CORE = addr("11");
const POOL = addr("22");
const SOCIAL = addr("33");
const CHAINLINK = addr("44");
const OPTIMISTIC = addr("55");
const OPTIMISTIC_B = addr("66");
const W1 = addr("1a");
const W2 = addr("2b");
const W3 = addr("3c");
const W4 = addr("4d");
const W5 = addr("5e");
const SPENDER = addr("7f");

const VALID_CID = "bafkreiaetah7i2fe64dti5aiyzz6pmrslyfmtxksxogoxowsvkqpboahni";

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
  const typeHash = keccak256(toBytes(params.typeString));
  return keccak256(concat(["0x1901", domainSeparator, params.structHash]));
}

function createMemoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    clear() {
      data.clear();
    },
    getItem(key: string) {
      return data.has(key) ? (data.get(key) as string) : null;
    },
    key(index: number) {
      return Array.from(data.keys())[index] ?? null;
    },
    removeItem(key: string) {
      data.delete(key);
    },
    setItem(key: string, value: string) {
      data.set(key, String(value));
    },
  } as Storage;
}

let memoryStorage: Storage;

beforeEach(() => {
  memoryStorage = createMemoryStorage();
  Object.defineProperty(globalThis, "localStorage", {
    value: memoryStorage,
    configurable: true,
    writable: true,
  });
});

afterEach(() => {
  delete (globalThis as { localStorage?: Storage }).localStorage;
});

describe("v1.1 env and deployment registry", () => {
  it("reads the new public env variables through static accesses and documents them", () => {
    const keys = [
      "NEXT_PUBLIC_OPENBET_OPTIMISTIC_RESOLVER_ADDRESS",
      "NEXT_PUBLIC_OPENBET_SOLANA_LEGACY_PROGRAM_IDS",
      "NEXT_PUBLIC_OPENBET_COMPANION_URL",
      "NEXT_PUBLIC_OPENBET_IPFS_GATEWAY_URL",
      "NEXT_PUBLIC_EVM_PAYMASTER_URL",
      "NEXT_PUBLIC_PYTH_HERMES_URL",
    ] as const;
    const originals = new Map<string, string | undefined>();
    for (const key of keys) {
      originals.set(key, process.env[key]);
      process.env[key] = `value-${key}`;
    }
    try {
      const env = readPublicEnv();
      for (const key of keys) {
        expect(env[key]).toBe(`value-${key}`);
      }
      const example = fs.readFileSync(new URL("../../.env.example", import.meta.url), "utf8");
      for (const key of keys) {
        expect(example).toContain(`${key}=`);
      }
    } finally {
      for (const [key, value] of originals) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it("supports optional optimisticBondResolver and samples.weth9 without breaking v1.0 fixtures", () => {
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
      NEXT_PUBLIC_OPENBET_OPTIMISTIC_RESOLVER_ADDRESS: OPTIMISTIC,
    };
    const resolved = resolveDeployment(8453, {}, env);
    expect(resolved.source).toBe("env");
    expect(resolved.contracts?.optimisticBondResolver).toBe(OPTIMISTIC);
    expect(classifyResolver(OPTIMISTIC.toLowerCase(), resolved)).toBe("optimistic-bond");
    expect(classifyResolver(OPTIMISTIC_B, resolved)).toBe("custom-unknown");

    const legacyEnv = { ...env, NEXT_PUBLIC_OPENBET_OPTIMISTIC_RESOLVER_ADDRESS: "" };
    const legacy = resolveDeployment(8453, {}, legacyEnv);
    expect(legacy.contracts).toEqual(baseContracts);
    expect("optimisticBondResolver" in (legacy.contracts ?? {})).toBe(false);

    const malformedOverride = resolveDeployment(
      8453,
      { 8453: { ...baseContracts, optimisticBondResolver: "0xnot-an-address" as Address } },
      {},
    );
    expect(malformedOverride.source).toBe("unconfigured");

    const registry: DeploymentRegistry = {
      "31337": {
        contracts: baseContracts,
        samples: { usdc: W1, weth: W4, weth9: W5, ethUsdFeed: W2 },
      },
    };
    const local = resolveDeployment(31337, {}, {}, registry);
    expect(local.source).toBe("registry");
    expect(local.samples).toEqual({ usdc: W1, weth: W4, weth9: W5, ethUsdFeed: W2 });
  });
});

describe("OptimisticConfig ABI codec", () => {
  const config: OptimisticConfig = {
    bondAmount: 10n ** 18n,
    challengeWindow: 3600n,
    settlementBuffer: 7200n,
    arbiters: [W1, W2],
    arbiterThreshold: 2,
    allowEarlyPropose: true,
    forbidStakedArbiter: false,
  };

  it("encodes exactly like Solidity abi.encode(OptimisticConfig) and round-trips", () => {
    expect(MIN_OPTIMISTIC_CHALLENGE_WINDOW).toBe(3600n);
    expect(MIN_OPTIMISTIC_SETTLEMENT_BUFFER).toBe(3600n);
    expect(MAX_UINT128).toBe((1n << 128n) - 1n);

    const encoded = encodeOptimisticConfig(config);
    const words = encoded.slice(2).match(/.{64}/g) ?? [];
    expect(words).toHaveLength(11);
    expect(words[0]).toBe("0".repeat(62) + "20");
    expect(BigInt(`0x${words[1]}`)).toBe(config.bondAmount);
    expect(BigInt(`0x${words[2]}`)).toBe(3600n);
    expect(BigInt(`0x${words[3]}`)).toBe(7200n);
    expect(BigInt(`0x${words[4]}`)).toBe(0xe0n);
    expect(BigInt(`0x${words[5]}`)).toBe(2n);
    expect(BigInt(`0x${words[6]}`)).toBe(1n);
    expect(BigInt(`0x${words[7]}`)).toBe(0n);
    expect(BigInt(`0x${words[8]}`)).toBe(2n);
    expect(words[9].toLowerCase().endsWith(W1.slice(2).toLowerCase())).toBe(true);
    expect(words[10].toLowerCase().endsWith(W2.slice(2).toLowerCase())).toBe(true);

    expect(decodeOptimisticConfig(encoded)).toEqual(config);
  });

  it("rejects every invalid config bound and duplicate/zero arbiters", () => {
    expect(() => encodeOptimisticConfig({ ...config, bondAmount: 0n })).toThrow();
    expect(() => encodeOptimisticConfig({ ...config, bondAmount: MAX_UINT128 + 1n })).toThrow();
    expect(() => encodeOptimisticConfig({ ...config, challengeWindow: 3599n })).toThrow();
    expect(() => encodeOptimisticConfig({ ...config, settlementBuffer: 3599n })).toThrow();
    expect(() => encodeOptimisticConfig({ ...config, arbiters: [] })).toThrow();
    expect(() =>
      encodeOptimisticConfig({
        ...config,
        arbiters: Array.from({ length: 33 }, () => W1),
      }),
    ).toThrow();
    expect(() =>
      encodeOptimisticConfig({ ...config, arbiters: [W1, W1.toLowerCase() as Address], arbiterThreshold: 1 }),
    ).toThrow();
    expect(() =>
      encodeOptimisticConfig({
        ...config,
        arbiters: ["0x0000000000000000000000000000000000000000" as Address],
        arbiterThreshold: 1,
      }),
    ).toThrow();
    expect(() => encodeOptimisticConfig({ ...config, arbiterThreshold: 0 })).toThrow();
    expect(() => encodeOptimisticConfig({ ...config, arbiterThreshold: 3 })).toThrow();
    expect(() => decodeOptimisticConfig("0x1234" as Hex)).toThrow();
  });
});

describe("OptimisticBondResolver EIP-712, tickets and error decoding", () => {
  const ACCOUNT_KEY =
    "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d" as const;
  const account = privateKeyToAccount(ACCOUNT_KEY);
  const chainId = 8453;
  const params = {
    chainId,
    verifyingContract: OPTIMISTIC,
    core: CORE,
    marketId: 7n,
    rulingOutcome: 2,
    refundBothBonds: true,
  };

  it("matches the Solidity ArbitrateDispute digest and binds core/market fields", () => {
    expect(optimisticResolverDomain(chainId, OPTIMISTIC)).toEqual({
      name: "OpenBetOptimisticBondResolver",
      version: "1",
      chainId,
      verifyingContract: OPTIMISTIC,
    });
    const typed = buildArbitrateDisputeTypedData(params);
    expect(typed.primaryType).toBe("ArbitrateDispute");
    expect(typed.types.ArbitrateDispute.map((field) => `${field.type} ${field.name}`)).toEqual([
      "address core",
      "uint256 marketId",
      "uint8 rulingOutcome",
      "bool refundBothBonds",
    ]);

    const typeString =
      "ArbitrateDispute(address core,uint256 marketId,uint8 rulingOutcome,bool refundBothBonds)";
    const structHash = keccak256(
      encodeAbiParameters(
        [
          { type: "bytes32" },
          { type: "address" },
          { type: "uint256" },
          { type: "uint8" },
          { type: "bool" },
        ],
        [keccak256(toBytes(typeString)), CORE, 7n, 2, true],
      ),
    );
    const digest = expectedDigest({
      domainName: "OpenBetOptimisticBondResolver",
      chainId,
      verifyingContract: OPTIMISTIC,
      typeString,
      structHash,
    });
    expect(hashArbitrateDisputeTypedData(params)).toBe(digest);
    expect(hashArbitrateDisputeTypedData({ ...params, core: POOL })).not.toBe(digest);
    expect(hashArbitrateDisputeTypedData({ ...params, marketId: 8n })).not.toBe(digest);
  });

  it("serializes/parses tickets and re-verifies EOA and ERC-1271 signatures locally", async () => {
    const typed = buildArbitrateDisputeTypedData(params);
    const signature = await account.signTypedData({
      domain: typed.domain,
      types: typed.types,
      primaryType: typed.primaryType,
      message: typed.message,
    });
    const ticket: OptimisticArbitrateTicket = {
      chainId,
      resolver: OPTIMISTIC,
      core: CORE,
      marketId: "7",
      rulingOutcome: 2,
      refundBothBonds: true,
      signer: account.address,
      signature,
    };
    const json = serializeOptimisticArbitrateTicket(ticket);
    expect(parseOptimisticArbitrateTicket(json)).toEqual(ticket);

    const aliasTicket = {
      chainId,
      verifyingContract: OPTIMISTIC,
      core: CORE,
      marketId: "7",
      rulingOutcome: 2,
      refundBothBonds: true,
      signer: account.address,
      signature,
    };
    expect(parseOptimisticArbitrateTicket(serializeOptimisticArbitrateTicket(aliasTicket))).toEqual(
      aliasTicket,
    );

    expect(() =>
      serializeOptimisticArbitrateTicket({ ...ticket, resolver: OPTIMISTIC_B, verifyingContract: OPTIMISTIC }),
    ).toThrow();
    expect(() => serializeOptimisticArbitrateTicket({ ...ticket, resolver: undefined })).toThrow();
    expect(() => parseOptimisticArbitrateTicket(JSON.stringify({ ...ticket, marketId: "abc" }))).toThrow();
    expect(() => parseOptimisticArbitrateTicket(JSON.stringify({ ...ticket, signature: "0x123" }))).toThrow();

    const eoaClient = {
      getBytecode: async () => undefined,
    } as unknown as PublicClient;
    const eoaResult = await verifyOptimisticArbitrateSignature({
      publicClient: eoaClient,
      ticket,
    });
    expect(eoaResult).toEqual({ valid: true, unwrappedSignature: signature, undeployedErc6492: false });

    const wrongCore = await verifyOptimisticArbitrateSignature({
      publicClient: eoaClient,
      ticket: { ...ticket, core: POOL },
    });
    expect(wrongCore.valid).toBe(false);

    let returnData: Hex = `0x1626ba7e${"0".repeat(56)}` as Hex;
    const smartClient = {
      getBytecode: async () => "0x6080",
      call: async () => ({ data: returnData }),
    } as unknown as PublicClient;
    const smartTicket: OptimisticArbitrateTicket = {
      ...ticket,
      signer: W4,
      signature: `0x${"ab".repeat(65)}` as Hex,
    };
    const smartResult = await verifyOptimisticArbitrateSignature({
      publicClient: smartClient,
      ticket: smartTicket,
    });
    expect(smartResult.valid).toBe(true);
    returnData = `0x1626ba7eff${"ff".repeat(29)}` as Hex;
    expect(
      (await verifyOptimisticArbitrateSignature({ publicClient: smartClient, ticket: smartTicket })).valid,
    ).toBe(false);
  });

  it("decodes OptimisticBondResolver errors with signer interpolation", () => {
    const data = encodeErrorResult({
      abi: OptimisticBondResolverABI,
      errorName: "StakedArbiterForbidden",
      args: [W4],
    });
    expect(decodeOpenBetError({ cause: { data } }, "core", dictionaries.en)).toBe(
      formatTemplate(dictionaries.en.errors.StakedArbiterForbidden, { signer: W4 }),
    );
    const noArg = encodeErrorResult({
      abi: OptimisticBondResolverABI,
      errorName: "ChallengeWindowClosed",
      args: [],
    });
    expect(decodeOpenBetError({ data: noArg }, "pool", dictionaries.en)).toBe(
      dictionaries.en.errors.ChallengeWindowClosed,
    );
  });
});

describe("CIDv1, ?cid= links and unified terms store", () => {
  it("computes exact IPFS raw CIDv1 values and validates the 59-char format", () => {
    expect(computeIpfsRawCidV1(new Uint8Array())).toBe(
      "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku",
    );
    expect(computeIpfsRawCidV1(new TextEncoder().encode('{"v":1,"title":"Test"}'))).toBe(VALID_CID);
    expect(isValidIpfsRawCidV1(VALID_CID)).toBe(true);
    expect(isValidIpfsRawCidV1("bafkreiaetah7i2fe64dti5aiyzz6pmrslyfmtxksxogoxowsvkqpboahn")) // 58 chars
      .toBe(false);
    expect(isValidIpfsRawCidV1(VALID_CID.toUpperCase())).toBe(false);
    expect(isValidIpfsRawCidV1(`${VALID_CID} `)).toBe(false);

    const encoded = encodeTermsPayload({ v: 1, title: "Test" });
    expect(Buffer.from(encodeCanonicalTermsBytes(encoded.envelope)).toString("base64url")).toBe(
      encoded.payload,
    );
  });

  it("round-trips ?cid= on EVM and Solana links and fails closed on malformed CIDs", () => {
    const evm = buildMarketQuery({
      chainId: 8453,
      kind: "core",
      contract: CORE,
      id: 1n,
      cid: VALID_CID,
    });
    expect(parseMarketQuery(evm)?.cid).toBe(VALID_CID);
    expect(() =>
      buildMarketQuery({ chainId: 8453, kind: "core", contract: CORE, id: 1n, cid: "bafkrei" }),
    ).toThrow();
    expect(
      parseMarketQuery(`chain=8453&kind=core&contract=${CORE}&id=1&cid=bad`),
    ).toBeNull();

    const program = "FCFxJgvQWykaXFSWS7bp4NZLQUcanrqe3oLMTGo79aNJ";
    const market = "H6ZhbAvc22DjNM981nLyHke2dQdnsLkAG3HBFAt6Cb9g";
    const solana = buildSolanaMarketQuery({
      cluster: "devnet",
      kind: "pool",
      program,
      market,
      cid: VALID_CID,
    });
    const parsedSolana = parseSolanaMarketQuery(solana);
    expect(parsedSolana?.cid).toBe(VALID_CID);
    expect(parsedSolana?.program).toBe(program);
    expect(parsedSolana?.market).toBe(market);
    expect(() =>
      buildSolanaMarketQuery({ cluster: "devnet", kind: "pool", program, market, cid: VALID_CID.toUpperCase() }),
    ).toThrow();
    expect(
      parseSolanaMarketQuery(
        `family=solana&cluster=devnet&kind=pool&program=${program}&market=${market}&cid=bad`,
      ),
    ).toBeNull();
  });

  it("caches only verified payloads, migrates legacy keys, and enforces the 256-entry LRU", () => {
    const terms = encodeTermsPayload({ v: 1, title: "Rule" });
    expect(cacheVerifiedTermsPayload(terms.payload, terms.termsHash)).toBe(true);
    expect(getCachedTermsPayload(terms.termsHash)).toBe(terms.payload);
    const rawCache = JSON.parse(memoryStorage.getItem("openbet:terms:v1") ?? "{}");
    expect(rawCache[terms.termsHash].payload).toBe(terms.payload);
    expect(rawCache[terms.termsHash].cidV1).toBe(
      computeIpfsRawCidV1(encodeCanonicalTermsBytes(terms.envelope)),
    );
    expect(typeof rawCache[terms.termsHash].updatedAt).toBe("number");

    const tampered = encodeTermsPayload({ v: 1, title: "Tampered" });
    expect(cacheVerifiedTermsPayload(tampered.payload, terms.termsHash)).toBe(false);
    expect(getCachedTermsPayload(terms.termsHash)).toBe(terms.payload);
    expect(getCachedTermsPayload(tampered.termsHash)).toBeNull();

    memoryStorage.clear();
    const legacyKey = "solana:devnet:core:PROGRAM:MARKET";
    memoryStorage.setItem(`openbet.terms.${legacyKey}`, terms.payload);
    expect(getCachedTermsPayload(terms.termsHash, legacyKey)).toBe(terms.payload);
    expect(JSON.parse(memoryStorage.getItem("openbet:terms:v1") ?? "{}")[terms.termsHash].payload).toBe(
      terms.payload,
    );

    memoryStorage.clear();
    const hashes: Hex[] = [];
    for (let index = 0; index <= MAX_ENTRIES; index += 1) {
      const encoded = encodeTermsPayload({ v: 1, title: `T${index}` });
      hashes.push(encoded.termsHash);
      expect(cacheVerifiedTermsPayload(encoded.payload, encoded.termsHash)).toBe(true);
    }
    expect(Object.keys(JSON.parse(memoryStorage.getItem("openbet:terms:v1") ?? "{}"))).toHaveLength(
      MAX_ENTRIES,
    );
    expect(getCachedTermsPayload(hashes[0])).toBeNull();
    expect(getCachedTermsPayload(hashes[hashes.length - 1])).not.toBeNull();
  });

  it("resolves manual > url > cache > companion > ipfs with tamper, size and hash checks", async () => {
    const terms = encodeTermsPayload({ v: 1, title: "Resolve me", outcomes: ["YES", "NO"] });
    const tampered = encodeTermsPayload({ v: 1, title: "Tampered" });
    const rawBytes = encodeCanonicalTermsBytes(terms.envelope);
    const cid = computeIpfsRawCidV1(rawBytes);

    // Manual paste wins over a tampered URL and never fetches.
    let fetchCalls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchMock = (async (input: string | URL | Request, init?: RequestInit) => {
      fetchCalls.push({ url: String(input), init });
      return new Response(JSON.stringify({ payload: terms.payload }), { status: 200 });
    }) as typeof fetch;
    const manual = await resolveTermsForMarket({
      onchainTermsHash: terms.termsHash,
      manualPayload: terms.payload,
      urlPayload: tampered.payload,
      companionUrl: "https://companion.test",
      fetchImpl: fetchMock,
    });
    expect(manual.status).toBe("verified");
    expect(manual.source).toBe("manual");
    expect(fetchCalls).toHaveLength(0);

    // A tampered URL mismatch is returned immediately and never overwritten.
    memoryStorage.clear();
    fetchCalls = [];
    const urlMismatch = await resolveTermsForMarket({
      onchainTermsHash: terms.termsHash,
      urlPayload: tampered.payload,
      companionUrl: "https://companion.test",
      cidHint: cid,
      ipfsGatewayUrl: "https://ipfs.test",
      fetchImpl: fetchMock,
    });
    expect(urlMismatch.status).toBe("mismatch");
    expect(urlMismatch.source).toBe("url");
    expect(fetchCalls).toHaveLength(0);

    // Local cache tier.
    cacheVerifiedTermsPayload(terms.payload, terms.termsHash);
    fetchCalls = [];
    const cached = await resolveTermsForMarket({
      onchainTermsHash: terms.termsHash,
      companionUrl: "https://companion.test",
      fetchImpl: fetchMock,
    });
    expect(cached.status).toBe("verified");
    expect(cached.source).toBe("cache");
    expect(fetchCalls).toHaveLength(0);

    // Companion tier (JSON wrapper) verifies, caches and normalizes the URL.
    memoryStorage.clear();
    fetchCalls = [];
    const companion = await resolveTermsFromRemote({
      onchainTermsHash: terms.termsHash,
      companionUrl: "https://companion.test/",
      fetchImpl: fetchMock,
    });
    expect(companion.status).toBe("verified");
    expect(companion.source).toBe("companion");
    expect(companion.payload).toBe(terms.payload);
    expect(fetchCalls[0].url).toBe(`https://companion.test/v1/terms/${terms.termsHash}`);
    expect(getCachedTermsPayload(terms.termsHash)).toBe(terms.payload);

    // Oversized Companion responses are rejected before parsing/caching.
    memoryStorage.clear();
    const oversizedFetch = (async () => {
      const huge = JSON.stringify({ payload: "a".repeat(MAX_TERMS_BYTES) });
      return new Response(huge, { status: 200 });
    }) as typeof fetch;
    const oversized = await resolveTermsForMarket({
      onchainTermsHash: terms.termsHash,
      companionUrl: "https://companion.test",
      fetchImpl: oversizedFetch,
    });
    expect(oversized.status).toBe("missing-payload");
    expect(getCachedTermsPayload(terms.termsHash)).toBeNull();

    // IPFS raw tier verifies CIDv1 + keccak256 + TermsEnvelopeV1.
    memoryStorage.clear();
    fetchCalls = [];
    const ipfsFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      fetchCalls.push({ url: String(input), init });
      return new Response(Buffer.from(rawBytes) as unknown as BodyInit, { status: 200 });
    }) as typeof fetch;
    const ipfs = await resolveTermsForMarket({
      onchainTermsHash: terms.termsHash,
      cidHint: cid,
      ipfsGatewayUrl: "https://ipfs.test/",
      fetchImpl: ipfsFetch,
    });
    expect(ipfs.status).toBe("verified");
    expect(ipfs.source).toBe("ipfs");
    expect(ipfs.cidV1).toBe(cid);
    expect(fetchCalls[0].url).toBe(`https://ipfs.test/ipfs/${cid}?format=raw`);
    expect(getCachedTermsPayload(terms.termsHash)).toBe(terms.payload);

    // Wrong CID or wrong onchain hash fails closed and never caches.
    memoryStorage.clear();
    const wrongCid = computeIpfsRawCidV1(new TextEncoder().encode("different"));
    const badCid = await resolveTermsForMarket({
      onchainTermsHash: terms.termsHash,
      cidHint: wrongCid,
      ipfsGatewayUrl: "https://ipfs.test",
      fetchImpl: ipfsFetch,
    });
    expect(badCid.status).toBe("missing-payload");
    expect(getCachedTermsPayload(terms.termsHash)).toBeNull();

    const wrongHash = await resolveTermsForMarket({
      onchainTermsHash: tampered.termsHash,
      cidHint: cid,
      ipfsGatewayUrl: "https://ipfs.test",
      fetchImpl: ipfsFetch,
    });
    expect(wrongHash.status).toBe("mismatch");
    expect(getCachedTermsPayload(tampered.termsHash)).toBeNull();

    // Zero hash short-circuits to uncommitted without remote fetches.
    fetchCalls = [];
    const uncommitted = await resolveTermsForMarket({
      onchainTermsHash: zeroHash,
      companionUrl: "https://companion.test",
      fetchImpl: fetchMock,
    });
    expect(uncommitted.status).toBe("uncommitted");
    expect(fetchCalls).toHaveLength(0);
  });

  it("publishes terms to Companion with PUT /v1/terms/<hash>", async () => {
    const terms = encodeTermsPayload({ v: 1, title: "Publish" });
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchMock = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return new Response(null, { status: 200 });
    }) as typeof fetch;
    expect(
      await publishTermsToCompanion({
        companionUrl: "https://companion.test/",
        payload: terms.payload,
        termsHash: terms.termsHash,
        fetchImpl: fetchMock,
      }),
    ).toBe(true);
    expect(calls[0].url).toBe(`https://companion.test/v1/terms/${terms.termsHash}`);
    expect(calls[0].init?.method).toBe("PUT");
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({ payload: terms.payload });
  });
});

describe("zero-trust ticket relay client", () => {
  it("builds canonical EVM and case-sensitive Solana market keys", () => {
    expect(buildEvmTicketMarketKey(8453, CORE, 42n)).toBe(
      `evm:8453:${CORE.toLowerCase()}:42`,
    );
    expect(buildEvmTicketMarketKey(8453, CORE.toLowerCase(), "007")).toBe(
      `evm:8453:${CORE.toLowerCase()}:7`,
    );
    expect(
      buildSolanaTicketMarketKey(
        "devnet",
        "  PROGRAMcaseSensitive111111111111111111111111  ",
        "  MarketcaseSensitive222222222222222222222222  ",
      ),
    ).toBe(
      "solana:devnet:PROGRAMcaseSensitive111111111111111111111111:MarketcaseSensitive222222222222222222222222",
    );
    expect(() => buildEvmTicketMarketKey(0, CORE, 1n)).toThrow();
    expect(() => buildSolanaTicketMarketKey("devnet", " ", "market")).toThrow();
    expect(TICKET_RELAY_KINDS).toEqual([
      "evm-mutual-resolve",
      "evm-pool-invite",
      "evm-witness-vote",
      "evm-optimistic-arbitrate",
      "solana-mutual-resolve",
      "solana-pool-invite",
      "solana-witness-vote",
      "solana-optimistic-arbitrate",
    ]);
  });

  it("publishes tickets and only returns relay tickets re-verified locally", async () => {
    const marketKey = buildEvmTicketMarketKey(8453, OPTIMISTIC, 7n);
    const publishCalls: Array<{ url: string; init?: RequestInit }> = [];
    const publishFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      publishCalls.push({ url: String(input), init });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;
    for (const kind of TICKET_RELAY_KINDS) {
      expect(
        await publishTicketToRelay({
          companionUrl: "https://companion.test/",
          ticketKind: kind,
          marketKey,
          rawTicket: `{"ticket":"${kind}"}`,
          fetchImpl: publishFetch,
        }),
      ).toBe(true);
    }
    expect(publishCalls).toHaveLength(TICKET_RELAY_KINDS.length);
    expect(publishCalls[0].url).toBe("https://companion.test/v1/tickets");
    expect(publishCalls[0].init?.method).toBe("POST");
    expect(JSON.parse(String(publishCalls[0].init?.body))).toEqual({
      ticketKind: "evm-mutual-resolve",
      marketKey,
      rawTicket: '{"ticket":"evm-mutual-resolve"}',
    });

    const rawGood = '{"ticket":"good"}';
    const rawBadSig = '{"ticket":"bad-sig"}';
    const rawWrongKind = '{"ticket":"wrong-kind"}';
    const rawWrongMarket = '{"ticket":"wrong-market"}';
    const fetchCalls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchMock = (async (input: string | URL | Request, init?: RequestInit) => {
      fetchCalls.push({ url: String(input), init });
      return new Response(
        JSON.stringify({
          tickets: [
            { ticketKind: "evm-witness-vote", marketKey, rawTicket: rawGood },
            { ticketKind: "evm-witness-vote", marketKey, rawTicket: rawBadSig },
            { ticketKind: "evm-mutual-resolve", marketKey, rawTicket: rawWrongKind },
            { ticketKind: "evm-witness-vote", marketKey: "evm:8453:other:1", rawTicket: rawWrongMarket },
          ],
        }),
        { status: 200 },
      );
    }) as typeof fetch;
    const verifiedInputs: string[] = [];
    const tickets = await fetchTicketsFromRelay({
      companionUrl: "https://companion.test",
      ticketKind: "evm-witness-vote",
      marketKey,
      verifyTicket: async (rawTicket) => {
        verifiedInputs.push(rawTicket);
        return rawTicket === rawGood;
      },
      fetchImpl: fetchMock,
    });
    expect(tickets).toEqual([rawGood]);
    expect(verifiedInputs).toEqual([rawGood, rawBadSig]);
    const query = new URL(fetchCalls[0].url);
    expect(query.pathname).toBe("/v1/tickets");
    expect(query.searchParams.get("ticketKind")).toBe("evm-witness-vote");
    expect(query.searchParams.get("marketKey")).toBe(marketKey);

    // Plain string arrays are also accepted and object verify results honored.
    const plainFetch = (async () =>
      new Response(JSON.stringify([rawGood, rawBadSig]), { status: 200 })) as typeof fetch;
    const plain = await fetchTicketsFromRelay({
      companionUrl: "https://companion.test",
      ticketKind: "evm-witness-vote",
      marketKey,
      verifyTicket: async (rawTicket) => ({ valid: rawTicket === rawGood }),
      fetchImpl: plainFetch,
    });
    expect(plain).toEqual([rawGood]);
  });
});

describe("EVM WETH9 registry, funding planner, EIP-5792 batching and paymaster", () => {
  const baseContracts = {
    core: CORE,
    pool: POOL,
    socialMultisigResolver: SOCIAL,
    chainlinkPriceResolver: CHAINLINK,
  };

  it("registers all canonical WETH9 addresses and resolves Anvil only from samples.weth9", () => {
    expect(CANONICAL_WETH9_ADDRESSES[1]).toBe("0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2");
    expect(CANONICAL_WETH9_ADDRESSES[8453]).toBe("0x4200000000000000000000000000000000000006");
    expect(CANONICAL_WETH9_ADDRESSES[10]).toBe("0x4200000000000000000000000000000000000006");
    expect(CANONICAL_WETH9_ADDRESSES[42161]).toBe("0x82aF49447D8a07e3bd95BD0d56f35241523fBab1");
    expect(CANONICAL_WETH9_ADDRESSES[11155111]).toBe(
      "0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14",
    );
    expect(CANONICAL_WETH9_ADDRESSES[84532]).toBe("0x4200000000000000000000000000000000000006");
    expect(CANONICAL_WETH9_ADDRESSES[11155420]).toBe(
      "0x4200000000000000000000000000000000000006",
    );
    expect(CANONICAL_WETH9_ADDRESSES[421614]).toBe(
      "0x980B62Da83eFf3D4576C647993b0c1D7faf17c73",
    );
    expect(getCanonicalWeth9Address(999999)).toBeNull();

    const onlyMockWeth = resolveDeployment(
      31337,
      {},
      {},
      { "31337": { contracts: baseContracts, samples: { weth: W4 } } },
    );
    expect(getCanonicalWeth9Address(31337, onlyMockWeth)).toBeNull();
    expect(
      canUnwrapWethClaim({
        chainId: 31337,
        tokenAddress: W4,
        connectedAddress: W1,
        recipientAddress: W1,
        resolvedDeployment: onlyMockWeth,
      }),
    ).toBe(false);

    const withWeth9 = resolveDeployment(
      31337,
      {},
      {},
      { "31337": { contracts: baseContracts, samples: { weth: W4, weth9: W5 } } },
    );
    expect(getCanonicalWeth9Address(31337, withWeth9)).toBe(W5);
    expect(
      canUnwrapWethClaim({
        chainId: 31337,
        tokenAddress: W5.toLowerCase(),
        connectedAddress: W1.toLowerCase(),
        recipientAddress: W1,
        resolvedDeployment: withWeth9,
      }),
    ).toBe(true);
  });

  it("plans native-ETH wraps and USDT-safe zero-reset approvals", () => {
    const weth9 = CANONICAL_WETH9_ADDRESSES[8453];
    const calls = planEvmFundingCalls({
      requiredStake: 100n,
      currentAllowance: 30n,
      spender: SPENDER,
      useNativeEth: true,
      currentWethBalance: 40n,
      tokenAddress: weth9,
      chainId: 8453,
    });
    expect(calls).toHaveLength(3);
    expect(calls.wrapDeficit).toBe(60n);
    expect(calls.calls).toBe(calls);
    expect(calls[0].to).toBe(weth9);
    expect(calls[0].value).toBe("0x3c");
    expect(
      decodeFunctionData({
        abi: [
          {
            type: "function",
            name: "deposit",
            stateMutability: "payable",
            inputs: [],
            outputs: [],
          },
        ] as const,
        data: calls[0].data ?? "0x",
      }).functionName,
    ).toBe("deposit");

    const reset = decodeFunctionData({
      abi: IERC20MetadataABI,
      data: calls[1].data ?? "0x",
    });
    expect(reset.functionName).toBe("approve");
    expect(reset.args).toEqual([SPENDER, 0n]);
    const exact = decodeFunctionData({
      abi: IERC20MetadataABI,
      data: calls[2].data ?? "0x",
    });
    expect(exact.args).toEqual([SPENDER, 100n]);

    const zeroAllowance = planEvmFundingCalls({
      requiredStake: 100n,
      currentAllowance: 0n,
      spender: SPENDER,
      useNativeEth: true,
      currentWethBalance: 100n,
      tokenAddress: weth9,
      chainId: 8453,
    });
    expect(zeroAllowance).toHaveLength(1);
    expect(zeroAllowance.wrapDeficit).toBe(0n);

    const alreadyApproved = planEvmFundingCalls({
      requiredStake: 100n,
      currentAllowance: 100n,
      spender: SPENDER,
      useNativeEth: true,
      currentWethBalance: 40n,
      tokenAddress: weth9,
      chainId: 8453,
    });
    expect(alreadyApproved).toHaveLength(1);
    expect(alreadyApproved[0].to).toBe(weth9);

    const usdc = planEvmFundingCalls({
      requiredStake: 25n,
      currentAllowance: 5n,
      spender: SPENDER,
      useNativeEth: false,
      tokenAddress: W3,
    });
    expect(usdc).toHaveLength(2);
    expect(usdc.every((call) => call.to === W3 && call.value === undefined)).toBe(true);
  });

  it("probes EIP-5792 capabilities in both atomicBatch and atomic.status shapes", async () => {
    const probeCalls: Array<{ method: string; params?: unknown }> = [];
    const request = async ({ method, params }: { method: string; params?: unknown[] }) => {
      probeCalls.push({ method, params });
      return {
        "0x2105": {
          atomicBatch: { supported: true },
          paymasterService: { supported: true },
        },
      };
    };
    const capabilities = await detectEvmBatchCapabilities({
      request,
      chainId: 8453,
      address: W1,
    });
    expect(capabilities).toEqual({
      atomicBatchSupported: true,
      paymasterServiceSupported: true,
    });
    expect(capabilities.supportsAtomicBatch).toBe(true);
    expect(capabilities.supportsPaymaster).toBe(true);
    expect(probeCalls[0].method).toBe("wallet_getCapabilities");

    const ready = await detectEvmBatchCapabilities(
      async () => ({ "0x2105": { atomic: { status: "ready" } } }),
      8453,
    );
    expect(ready.atomicBatchSupported).toBe(true);
    expect(ready.paymasterServiceSupported).toBe(false);

    const unsupported = await detectEvmBatchCapabilities({
      request: async () => ({ "0x2105": { atomic: { status: "unsupported" } } }),
      chainId: 8453,
    });
    expect(unsupported.atomicBatchSupported).toBe(false);

    const failing = await detectEvmBatchCapabilities({
      request: async () => {
        throw Object.assign(new Error("method not found"), { code: -32601 });
      },
      chainId: 8453,
    });
    expect(failing).toEqual({ atomicBatchSupported: false, paymasterServiceSupported: false });
  });

  it("executes wallet_sendCalls with paymaster, retries without paymaster, falls back to 1.0/sequential", async () => {
    const weth9 = CANONICAL_WETH9_ADDRESSES[8453];
    const calls = planEvmFundingCalls({
      requiredStake: 100n,
      currentAllowance: 0n,
      spender: SPENDER,
      useNativeEth: true,
      currentWethBalance: 40n,
      tokenAddress: weth9,
      chainId: 8453,
    });

    const makeProvider = (onSendCalls: (payload: any, attempt: number) => unknown) => {
      const requests: Array<{ method: string; params?: unknown[] }> = [];
      const request = async ({ method, params }: { method: string; params?: unknown[] }) => {
        requests.push({ method, params });
        if (method === "wallet_getCapabilities") {
          return {
            "0x2105": {
              atomicBatch: { supported: true },
              paymasterService: { supported: true },
            },
          };
        }
        if (method === "wallet_sendCalls") {
          const attempts = requests.filter((entry) => entry.method === "wallet_sendCalls").length;
          return onSendCalls(params?.[0], attempts);
        }
        throw new Error(`unexpected method ${method}`);
      };
      return { request, requests };
    };

    // Happy path attaches paymaster capabilities.
    const happy = makeProvider(() => ({ id: "0xbatch" }));
    const happyResult = await executeEvmBatchOrSequential({
      provider: { request: happy.request },
      chainId: 8453,
      calls,
      paymasterUrl: "https://paymaster.test",
    });
    expect(happyResult.mode).toBe("eip5792");
    expect(happyResult.batchId).toBe("0xbatch");
    expect(happyResult.paymasterUsed).toBe(true);
    const happySend = happy.requests.filter((entry) => entry.method === "wallet_sendCalls");
    expect(happySend).toHaveLength(1);
    expect((happySend[0].params?.[0] as any).version).toBe("2.0.0");
    expect((happySend[0].params?.[0] as any).atomicRequired).toBe(true);
    expect((happySend[0].params?.[0] as any).capabilities).toEqual({
      paymasterService: { url: "https://paymaster.test" },
    });
    expect((happySend[0].params?.[0] as any).calls).toHaveLength(2);

    // No paymaster URL means no capabilities even when wallet supports it.
    const noUrl = makeProvider(() => "0xstring-batch-id");
    const noUrlResult = await executeEvmBatchOrSequential({
      provider: { request: noUrl.request },
      chainId: 8453,
      calls,
      paymasterUrl: null,
    });
    expect(noUrlResult.batchId).toBe("0xstring-batch-id");
    expect(noUrlResult.paymasterUsed).toBe(false);
    const noUrlSend = noUrl.requests.filter((entry) => entry.method === "wallet_sendCalls");
    expect((noUrlSend[0].params?.[0] as any).capabilities).toBeUndefined();

    // 5700 retries without the paymaster capability, never sequentially.
    const retry = makeProvider((_payload, attempt) => {
      if (attempt === 1) throw Object.assign(new Error("unsupported capability"), { code: 5700 });
      return { id: "0xretried" };
    });
    const sequentialAfterRetry: unknown[] = [];
    const retryResult = await executeEvmBatchOrSequential({
      provider: { request: retry.request },
      chainId: 8453,
      calls,
      paymasterUrl: "https://paymaster.test",
      sendSequentialCall: async (call) => {
        sequentialAfterRetry.push(call);
        return undefined;
      },
    });
    expect(retryResult.mode).toBe("eip5792");
    expect(retryResult.batchId).toBe("0xretried");
    const retrySends = retry.requests.filter((entry) => entry.method === "wallet_sendCalls");
    expect(retrySends).toHaveLength(2);
    expect((retrySends[0].params?.[0] as any).capabilities).toBeDefined();
    expect((retrySends[1].params?.[0] as any).capabilities).toBeUndefined();
    expect(sequentialAfterRetry).toHaveLength(0);

    // 5760 falls back to version 1.0 without atomicRequired.
    const v1 = makeProvider((_payload, attempt) => {
      if (attempt === 1) throw Object.assign(new Error("atomicity not supported"), { code: 5760 });
      return { id: "0xv1" };
    });
    const v1Result = await executeEvmBatchOrSequential({
      provider: { request: v1.request },
      chainId: 8453,
      calls,
      paymasterUrl: "https://paymaster.test",
    });
    expect(v1Result.batchId).toBe("0xv1");
    const v1Sends = v1.requests.filter((entry) => entry.method === "wallet_sendCalls");
    expect(v1Sends).toHaveLength(2);
    expect((v1Sends[0].params?.[0] as any).version).toBe("2.0.0");
    expect((v1Sends[1].params?.[0] as any).version).toBe("1.0");
    expect((v1Sends[1].params?.[0] as any).atomicRequired).toBeUndefined();

    // 4200 / -32601 method unsupported falls back cleanly to sequential EOA steps.
    const methodUnsupported = makeProvider(() => {
      throw Object.assign(new Error("method not found"), { code: -32601 });
    });
    const sequentialCalls: unknown[] = [];
    const fallback = await executeEvmBatchOrSequential({
      provider: { request: methodUnsupported.request },
      chainId: 8453,
      calls,
      paymasterUrl: "https://paymaster.test",
      capabilities: { atomicBatchSupported: true, paymasterServiceSupported: true },
      sendSequentialCall: async (call) => {
        sequentialCalls.push(call);
        return `0x${sequentialCalls.length.toString(16).padStart(64, "0")}` as Hex;
      },
    });
    expect(fallback.mode).toBe("sequential");
    expect(fallback.batchId).toBeNull();
    expect(fallback.hashes).toHaveLength(2);
    expect(sequentialCalls).toHaveLength(2);
    expect(methodUnsupported.requests.filter((entry) => entry.method === "wallet_sendCalls")).toHaveLength(1);

    // User rejection is not retried and never double-submits sequentially.
    const rejected = makeProvider(() => {
      throw Object.assign(new Error("user rejected"), { code: 4001 });
    });
    let rejectedSequential = 0;
    await expect(
      executeEvmBatchOrSequential({
        provider: { request: rejected.request },
        chainId: 8453,
        calls,
        capabilities: { atomicBatchSupported: true, paymasterServiceSupported: false },
        sendSequentialCall: async () => {
          rejectedSequential += 1;
          return undefined;
        },
      }),
    ).rejects.toThrow(/user rejected/);
    expect(rejectedSequential).toBe(0);

    // Single call without atomic support skips wallet_sendCalls entirely.
    const single = makeProvider(() => ({ id: "should-not-be-used" }));
    const singleHashes: Hex[] = [];
    const singleResult = await executeEvmBatchOrSequential({
      provider: { request: single.request },
      chainId: 8453,
      calls: [calls[0]],
      capabilities: { atomicBatchSupported: false, paymasterServiceSupported: false },
      sendSequentialCall: async () => "0xabc" as Hex,
    });
    singleHashes.push(...singleResult.hashes);
    expect(singleResult.mode).toBe("sequential");
    expect(singleHashes).toEqual(["0xabc"]);
    expect(single.requests.filter((entry) => entry.method === "wallet_sendCalls")).toHaveLength(0);
  });

  it("only allows WETH9 unwrap when the connected wallet is the recipient", () => {
    const weth9 = CANONICAL_WETH9_ADDRESSES[8453];
    expect(
      canUnwrapWethClaim({
        chainId: 8453,
        tokenAddress: weth9,
        connectedAddress: W1.toLowerCase(),
        recipientAddress: W1,
      }),
    ).toBe(true);
    expect(
      canUnwrapWethClaim({
        chainId: 8453,
        tokenAddress: weth9,
        connectedAddress: W1,
        recipientAddress: W2,
      }),
    ).toBe(false);
    expect(
      canUnwrapWethClaim({
        chainId: 8453,
        tokenAddress: W4,
        connectedAddress: W1,
        recipientAddress: W1,
      }),
    ).toBe(false);
    expect(
      canUnwrapWethClaim({
        chainId: 999999,
        tokenAddress: weth9,
        connectedAddress: W1,
        recipientAddress: W1,
      }),
    ).toBe(false);
    expect(
      canUnwrapWethClaim({
        chainId: 8453,
        tokenAddress: weth9,
        connectedAddress: null,
        recipientAddress: W1,
      }),
    ).toBe(false);
  });

  it("confirms EIP-5792 batches across pending->confirmed receipts and fails closed on sub-receipt revert or timeout", async () => {
    const txHash = `0x${"ab".repeat(32)}` as Hex;
    const logTopic = `0x${"cd".repeat(32)}` as Hex;
    let pollCount = 0;
    const confirmed = await waitForEvmBatchConfirmation({
      batchId: "0xbatch-confirm",
      pollIntervalMs: 0,
      maxAttempts: 5,
      request: async ({ method, params }) => {
        expect(method).toBe("wallet_getCallsStatus");
        expect(params).toEqual(["0xbatch-confirm"]);
        pollCount += 1;
        if (pollCount < 3) {
          return { status: 100, receipts: [] };
        }
        return {
          status: 200,
          receipts: [
            {
              transactionHash: txHash,
              status: "0x1",
              logs: [],
            },
          ],
        };
      },
      publicClient: {
        getTransactionReceipt: async ({ hash }) => {
          expect(hash).toBe(txHash);
          return {
            transactionHash: txHash,
            blockHash: `0x${"ef".repeat(32)}` as Hex,
            blockNumber: 12n,
            status: "success",
            logs: [
              {
                address: CORE,
                data: "0x01",
                topics: [logTopic],
              },
            ],
          };
        },
      },
    });
    expect(pollCount).toBe(3);
    expect(confirmed.status).toBe(200);
    expect(confirmed.receipts).toHaveLength(1);
    expect(confirmed.receipts[0].logs[0].address).toBe(CORE);
    expect(confirmed.receipts[0].logs[0].topics).toEqual([logTopic]);

    // Fails closed if any sub-receipt reports status 0x0 even under top-level 200.
    await expect(
      waitForEvmBatchConfirmation({
        batchId: "0xbatch-revert",
        pollIntervalMs: 0,
        maxAttempts: 3,
        request: async () => ({
          status: 200,
          receipts: [{ transactionHash: txHash, status: "0x0", logs: [] }],
        }),
      }),
    ).rejects.toThrow(/sub-call reverted/);

    // Fails closed on timeout when batch remains pending (status 100).
    let timeoutPolls = 0;
    await expect(
      waitForEvmBatchConfirmation({
        batchId: "0xbatch-pending",
        pollIntervalMs: 0,
        maxAttempts: 4,
        request: async () => {
          timeoutPolls += 1;
          return { status: 100, receipts: [] };
        },
      }),
    ).rejects.toThrow(/Timed out waiting for EIP-5792 batch confirmation/);
    expect(timeoutPolls).toBe(4);
  });
});

describe("pari-mutuel slippage simulator and v1.1 i18n keys", () => {
  it("simulates dilution, projected payout and net profit without zero-division", () => {
    const simulation = simulatePariMutuelSlippage({
      additionalStake: 50n,
      existingUserOutcomeStake: 100n,
      existingUserTotalStake: 100n,
      existingOutcomePool: 300n,
      existingTotalPool: 1000n,
    });
    expect(simulation.preBetMultiplierBps).toBe(33_333n);
    expect(simulation.postBetMultiplierBps).toBe(30_000n);
    expect(simulation.dilutionImpactBps).toBe(999n);
    expect(simulation.projectedPayout).toBe(450n);
    expect(simulation.projectedNetProfit).toBe(300n);
    expect(simulation.shareOfOutcomeBps).toBe(4_285n);
    expect(simulation.hasCounterLiquidity).toBe(true);

    const emptyPool = simulatePariMutuelSlippage({
      additionalStake: 0n,
      existingUserOutcomeStake: 0n,
      existingUserTotalStake: 0n,
      existingOutcomePool: 0n,
      existingTotalPool: 0n,
    });
    expect(emptyPool).toEqual({
      preBetMultiplierBps: null,
      postBetMultiplierBps: null,
      dilutionImpactBps: null,
      projectedPayout: 0n,
      projectedNetProfit: 0n,
      shareOfOutcomeBps: 0n,
      hasCounterLiquidity: false,
    });

    const firstStake = simulatePariMutuelSlippage({
      additionalStake: 100n,
      existingUserOutcomeStake: 0n,
      existingUserTotalStake: 0n,
      existingOutcomePool: 0n,
      existingTotalPool: 0n,
    });
    expect(firstStake.preBetMultiplierBps).toBeNull();
    expect(firstStake.postBetMultiplierBps).toBe(10_000n);
    expect(firstStake.dilutionImpactBps).toBeNull();
    expect(firstStake.projectedPayout).toBe(100n);
    expect(firstStake.projectedNetProfit).toBe(0n);

    const hedged = simulatePariMutuelSlippage({
      additionalStake: 10n,
      existingUserOutcomeStake: 0n,
      existingUserTotalStake: 200n,
      existingOutcomePool: 100n,
      existingTotalPool: 300n,
    });
    expect(hedged.projectedNetProfit).toBeLessThan(0n);
    expect(hedged.hasCounterLiquidity).toBe(true);

    expect(() =>
      simulatePariMutuelSlippage({
        additionalStake: -1n,
        existingUserOutcomeStake: 0n,
        existingUserTotalStake: 0n,
        existingOutcomePool: 0n,
        existingTotalPool: 0n,
      }),
    ).toThrow();
  });

  it("provides natural, non-empty v1.1 dictionaries with placeholder parity", () => {
    const expectedErrors = [
      "InvalidCoreContract",
      "InvalidMarketKind",
      "InvalidBondAmount",
      "InvalidChallengeWindow",
      "InvalidSettlementBuffer",
      "InvalidArbiterList",
      "InvalidArbiterThreshold",
      "MarketResolverMismatch",
      "MarketNotOpenForProposal",
      "PoolUnmatched",
      "ObservationNotStarted",
      "EarlyProposeNotAllowed",
      "ProposalWindowClosed",
      "ProposalAlreadyExists",
      "NoExistingProposal",
      "ProposalNotProposed",
      "ProposalNotChallenged",
      "SelfChallengeForbidden",
      "ChallengeWindowClosed",
      "ChallengeWindowActive",
      "MarketAlreadySettled",
      "ProposalNotFinalized",
      "ProposalChallengedNotArbitrated",
      "NotAnArbiter",
      "DuplicateArbiter",
      "StakedArbiterForbidden",
      "InvalidArbiterSignature",
    ] as const;
    const locales: Locale[] = ["zh-CN", "zh-TW", "en", "ja", "ko"];
    for (const locale of locales) {
      const dict: TranslationDictionary = dictionaries[locale];
      for (const key of expectedErrors) {
        expect(dict.errors[key].trim().length, `${locale}:${key}`).toBeGreaterThan(0);
      }
      expect(dict.errors.UnsupportedToken.trim().length).toBeGreaterThan(0);
      expect(dict.errors.solana.InvalidOptimisticConfig.trim().length).toBeGreaterThan(0);
      expect(dict.errors.solana.OptimisticNotFinalized.trim().length).toBeGreaterThan(0);
      expect(dict.errors.solana.OptimisticBondsUnclaimed.trim().length).toBeGreaterThan(0);
      expect(dict.errors.solana.UnsupportedMint.trim().length).toBeGreaterThan(0);
      expect(dict.resolvers.optimisticBond.status.NONE.trim().length).toBeGreaterThan(0);
      expect(dict.resolvers.optimisticBond.status.PROPOSED.trim().length).toBeGreaterThan(0);
      expect(dict.resolvers.optimisticBond.status.CHALLENGED.trim().length).toBeGreaterThan(0);
      expect(dict.resolvers.optimisticBond.status.ARBITRATED.trim().length).toBeGreaterThan(0);
      expect(dict.resolvers.optimisticBond.status.FINALIZED.trim().length).toBeGreaterThan(0);
      expect(dict.resolvers.optimisticBond.status.DEADLOCKED.trim().length).toBeGreaterThan(0);
      expect(dict.resolvers.optimisticBond.proposeAction.trim().length).toBeGreaterThan(0);
      expect(dict.resolvers.optimisticBond.refundBothBondsLabel.trim().length).toBeGreaterThan(0);
      expect(dict.portfolio.title.trim().length).toBeGreaterThan(0);
      expect(dict.portfolio.sourceIndexer.trim().length).toBeGreaterThan(0);
      expect(dict.v11.relaySyncedCount).toContain("{count}");
      expect(dict.v11.discoverPythAction.trim().length).toBeGreaterThan(0);
      expect(dict.v11.noCounterLiquidityWarning.trim().length).toBeGreaterThan(0);
    }
  });

  it("enforces the strict {ETH/WETH9, USDC, USDT} and {SOL/wSOL, USDC, USDT} collateral allowlists", () => {
    const baseSet = getSupportedEvmTokens(8453);
    expect(baseSet.weth).toBe("0x4200000000000000000000000000000000000006");
    expect(baseSet.usdc).toBe("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913");
    expect(baseSet.usdt).toBe("0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2");
    expect(isSupportedEvmToken(8453, baseSet.weth)).toBe(true);
    expect(isSupportedEvmToken(8453, baseSet.usdc)).toBe(true);
    expect(isSupportedEvmToken(8453, baseSet.usdt)).toBe(true);
    expect(isSupportedEvmToken(8453, "0x1111111111111111111111111111111111111111")).toBe(false);

    const mainnetSol = getSupportedSolanaMints("mainnet-beta");
    expect(mainnetSol).toEqual({
      sol: "So11111111111111111111111111111111111111112",
      usdc: SOLANA_USDC_MAINNET_MINT,
      usdt: SOLANA_USDT_MAINNET_MINT,
    });
    expect(isSupportedSolanaMint("mainnet-beta", mainnetSol.sol)).toBe(true);
    expect(isSupportedSolanaMint("mainnet-beta", mainnetSol.usdc)).toBe(true);
    expect(isSupportedSolanaMint("mainnet-beta", mainnetSol.usdt)).toBe(true);
    expect(isSupportedSolanaMint("mainnet-beta", SOLANA_USDC_DEVNET_MINT)).toBe(false);
    expect(isSupportedSolanaMint("mainnet-beta", "11111111111111111111111111111111")).toBe(false);

    const devnetSol = getSupportedSolanaMints("devnet");
    expect(devnetSol.usdc).toBe(SOLANA_USDC_DEVNET_MINT);
    expect(devnetSol.usdt).toBe(SOLANA_USDT_DEVNET_MINT);
    expect(isSupportedSolanaMint("devnet", SOLANA_USDC_DEVNET_MINT)).toBe(true);
    expect(isSupportedSolanaMint("devnet", SOLANA_USDT_DEVNET_MINT)).toBe(true);
    expect(isSupportedSolanaMint("devnet", "11111111111111111111111111111111")).toBe(false);
  });

  it("reads dynamic on-chain {WETH, USDC, USDT} overrides from deployed contracts", async () => {
    const customWeth = W1;
    const customUsdc = W2;
    const customUsdt = W3;
    const onChain = await readOnChainSupportedEvmTokens(
      {
        readContract: async ({ functionName }) => {
          if (functionName === "WETH") return customWeth;
          if (functionName === "USDC") return customUsdc;
          if (functionName === "USDT") return customUsdt;
          throw new Error(`unexpected ${functionName}`);
        },
      },
      CORE,
    );
    expect(onChain).toEqual({
      weth: customWeth,
      usdc: customUsdc,
      usdt: customUsdt,
    });
    const dynamicSet = getSupportedEvmTokens(84532, undefined, onChain);
    expect(dynamicSet).toEqual({
      weth: customWeth,
      usdc: customUsdc,
      usdt: customUsdt,
      isLocalMocks: false,
    });
    expect(isSupportedEvmToken(84532, customUsdt, undefined, onChain)).toBe(true);
    expect(
      isSupportedEvmToken(
        84532,
        "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
        undefined,
        onChain,
      ),
    ).toBe(false);
  });

  it("enforces per-call timeout on hung wallet_getCallsStatus and honors dynamic weth9Address in canUnwrapWethClaim", async () => {
    let attempts = 0;
    await expect(
      waitForEvmBatchConfirmation({
        batchId: "0xhung-batch",
        pollIntervalMs: 5,
        maxAttempts: 2,
        callTimeoutMs: 50,
        request: () => {
          attempts += 1;
          return new Promise(() => {
            // Simulates a hung wallet RPC that never settles.
          });
        },
      }),
    ).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof EvmBatchPendingTimeoutError &&
        err.batchId === "0xhung-batch" &&
        /Timed out waiting for EIP-5792 batch confirmation/i.test(err.message)
      );
    });
    expect(attempts).toBe(2);

    const customWeth = W5;
    expect(
      canUnwrapWethClaim({
        chainId: 31337,
        tokenAddress: customWeth,
        connectedAddress: W1,
        recipientAddress: W1,
        weth9Address: customWeth,
      }),
    ).toBe(true);
    expect(
      canUnwrapWethClaim({
        chainId: 31337,
        tokenAddress: W4,
        connectedAddress: W1,
        recipientAddress: W1,
        weth9Address: customWeth,
      }),
    ).toBe(false);
  });

  it("bounds wall-clock confirmation by totalTimeoutMs, fails fast on 5730/4001, and guards empty confirmed receipts when requireReceipts=true", async () => {
    const started = Date.now();
    await expect(
      waitForEvmBatchConfirmation({
        batchId: "0xwall-clock",
        maxAttempts: 300,
        callTimeoutMs: 8_000,
        totalTimeoutMs: 120,
        pollIntervalMs: 50,
        request: () =>
          new Promise(() => {
            // Never resolves.
          }),
      }),
    ).rejects.toBeInstanceOf(EvmBatchPendingTimeoutError);
    expect(Date.now() - started).toBeLessThan(1_500);

    let unknownBundleCalls = 0;
    await expect(
      waitForEvmBatchConfirmation({
        batchId: "0xdead-bundle",
        maxAttempts: 10,
        pollIntervalMs: 5,
        request: async () => {
          unknownBundleCalls += 1;
          throw Object.assign(new Error("Unknown bundle id"), { code: 5730 });
        },
      }),
    ).rejects.toSatisfy((err: unknown) => {
      return err instanceof Error && !(err instanceof EvmBatchPendingTimeoutError);
    });
    expect(unknownBundleCalls).toBe(1);

    await expect(
      waitForEvmBatchConfirmation({
        batchId: "0xempty-receipts",
        maxAttempts: 2,
        pollIntervalMs: 5,
        requireReceipts: true,
        request: async () => ({ status: 200, receipts: [] }),
      }),
    ).rejects.toBeInstanceOf(EvmBatchPendingTimeoutError);
  });
});
