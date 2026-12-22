/**
 * Minimal viem-compatible ABIs for OpenBet EVM contracts used by the Node 22
 * companion server and keeper. Hand-maintained mirrors of `web/src/abi/*.ts`.
 */

const fn = (name, inputs, outputs, stateMutability) => ({
  type: "function",
  name,
  inputs,
  outputs,
  stateMutability,
});

const event = (name, inputs) => ({ type: "event", name, inputs, anonymous: false });

const input = (name, type, internalType = type) => ({ name, type, internalType });
const output = (type, name = "") => ({ name, type, internalType: type });

const BET_TUPLE = {
  name: "",
  type: "tuple",
  internalType: "struct BetTypes.Bet",
  components: [
    { name: "maker", type: "address", internalType: "address" },
    { name: "taker", type: "address", internalType: "address" },
    { name: "token", type: "address", internalType: "address" },
    { name: "resolver", type: "address", internalType: "address" },
    { name: "makerStake", type: "uint256", internalType: "uint256" },
    { name: "takerStake", type: "uint256", internalType: "uint256" },
    { name: "acceptDeadline", type: "uint64", internalType: "uint64" },
    { name: "lockedAt", type: "uint64", internalType: "uint64" },
    { name: "expiry", type: "uint64", internalType: "uint64" },
    { name: "resolveDeadline", type: "uint64", internalType: "uint64" },
    { name: "status", type: "uint8", internalType: "enum BetTypes.BetStatus" },
    { name: "finalOutcome", type: "uint8", internalType: "uint8" },
    { name: "termsHash", type: "bytes32", internalType: "bytes32" },
    { name: "resolverData", type: "bytes", internalType: "bytes" },
  ],
};

const POOL_TUPLE = {
  name: "",
  type: "tuple",
  internalType: "struct BetTypes.Pool",
  components: [
    { name: "creator", type: "address", internalType: "address" },
    { name: "token", type: "address", internalType: "address" },
    { name: "resolver", type: "address", internalType: "address" },
    { name: "gateSigner", type: "address", internalType: "address" },
    { name: "bettingCloseTime", type: "uint64", internalType: "uint64" },
    { name: "expiry", type: "uint64", internalType: "uint64" },
    { name: "resolveDeadline", type: "uint64", internalType: "uint64" },
    { name: "numOutcomes", type: "uint8", internalType: "uint8" },
    { name: "activeOutcomesCount", type: "uint8", internalType: "uint8" },
    { name: "finalOutcome", type: "uint8", internalType: "uint8" },
    { name: "status", type: "uint8", internalType: "enum BetTypes.PoolStatus" },
    { name: "maxStakePerUser", type: "uint256", internalType: "uint256" },
    { name: "totalPool", type: "uint256", internalType: "uint256" },
    { name: "termsHash", type: "bytes32", internalType: "bytes32" },
    { name: "resolverData", type: "bytes", internalType: "bytes" },
  ],
};

const PROPOSAL_TUPLE = {
  name: "",
  type: "tuple",
  internalType: "struct IOptimisticBondResolver.Proposal",
  components: [
    { name: "marketKind", type: "uint8", internalType: "uint8" },
    { name: "status", type: "uint8", internalType: "enum IOptimisticBondResolver.ProposalStatus" },
    { name: "proposedOutcome", type: "uint8", internalType: "uint8" },
    { name: "finalOutcome", type: "uint8", internalType: "uint8" },
    { name: "refundBothBonds", type: "bool", internalType: "bool" },
    { name: "proposerClaimed", type: "bool", internalType: "bool" },
    { name: "challengerClaimed", type: "bool", internalType: "bool" },
    { name: "token", type: "address", internalType: "address" },
    { name: "proposer", type: "address", internalType: "address" },
    { name: "challenger", type: "address", internalType: "address" },
    { name: "bondAmount", type: "uint256", internalType: "uint256" },
    { name: "observationStart", type: "uint64", internalType: "uint64" },
    { name: "proposedAt", type: "uint64", internalType: "uint64" },
    { name: "challengeDeadline", type: "uint64", internalType: "uint64" },
    { name: "resolveDeadline", type: "uint64", internalType: "uint64" },
  ],
};

export const OPENBET_CORE_ABI = [
  fn("DOMAIN_SEPARATOR", [], [output("bytes32")], "view"),
  fn("MUTUAL_RESOLVE_TYPEHASH", [], [output("bytes32")], "view"),
  fn("nextBetId", [], [output("uint256")], "view"),
  fn("getBet", [input("betId", "uint256")], [BET_TUPLE], "view"),
  fn("claimed", [input("", "uint256"), input("", "address")], [output("bool")], "view"),
  fn("hasStake", [input("marketId", "uint256"), input("account", "address")], [output("bool")], "view"),
  fn("hashMutualResolve", [input("betId", "uint256"), input("outcome", "uint8"), input("deadline", "uint256")], [output("bytes32")], "view"),
  fn(
    "mutualResolve",
    [
      input("betId", "uint256"),
      input("outcome", "uint8"),
      input("sigDeadline", "uint256"),
      input("makerSig", "bytes"),
      input("takerSig", "bytes"),
    ],
    [],
    "nonpayable",
  ),
  fn("resolve", [input("betId", "uint256"), input("proof", "bytes")], [], "nonpayable"),
  fn("triggerTimeoutVoid", [input("betId", "uint256")], [], "nonpayable"),
];

export const OPENBET_POOL_ABI = [
  fn("DOMAIN_SEPARATOR", [], [output("bytes32")], "view"),
  fn("POOL_INVITE_TYPEHASH", [], [output("bytes32")], "view"),
  fn("nextPoolId", [], [output("uint256")], "view"),
  fn("getPool", [input("poolId", "uint256")], [POOL_TUPLE], "view"),
  fn("claimed", [input("", "uint256"), input("", "address")], [output("bool")], "view"),
  fn("outcomePool", [input("", "uint256"), input("", "uint8")], [output("uint256")], "view"),
  fn(
    "userOutcomeStake",
    [input("", "uint256"), input("", "uint8"), input("", "address")],
    [output("uint256")],
    "view",
  ),
  fn("userTotalStake", [input("", "uint256"), input("", "address")], [output("uint256")], "view"),
  fn("hasStake", [input("marketId", "uint256"), input("account", "address")], [output("bool")], "view"),
  fn("hashPoolInvite", [input("poolId", "uint256"), input("bettor", "address"), input("deadline", "uint256")], [output("bytes32")], "view"),
  fn("voidUnmatchedPool", [input("poolId", "uint256")], [], "nonpayable"),
  fn("resolve", [input("poolId", "uint256"), input("proof", "bytes")], [], "nonpayable"),
  fn("triggerTimeoutVoid", [input("poolId", "uint256")], [], "nonpayable"),
  event("BetPlaced", [
    { name: "poolId", type: "uint256", indexed: true, internalType: "uint256" },
    { name: "bettor", type: "address", indexed: true, internalType: "address" },
    { name: "outcomeId", type: "uint8", indexed: true, internalType: "uint8" },
    { name: "amount", type: "uint256", indexed: false, internalType: "uint256" },
    { name: "newOutcomeTotal", type: "uint256", indexed: false, internalType: "uint256" },
    { name: "newPoolTotal", type: "uint256", indexed: false, internalType: "uint256" },
  ]),
];

export const SOCIAL_MULTISIG_RESOLVER_ABI = [
  fn("DOMAIN_SEPARATOR", [], [output("bytes32")], "view"),
  fn("WITNESS_VOTE_TYPEHASH", [], [output("bytes32")], "view"),
  fn(
    "hashWitnessVote",
    [input("core", "address"), input("marketId", "uint256"), input("outcome", "uint8")],
    [output("bytes32")],
    "view",
  ),
];

export const CHAINLINK_PRICE_RESOLVER_ABI = [
  fn("SEQUENCER_UPTIME_FEED", [], [output("address")], "view"),
];

export const OPTIMISTIC_BOND_RESOLVER_ABI = [
  fn("DOMAIN_SEPARATOR", [], [output("bytes32")], "view"),
  fn("ARBITRATE_DISPUTE_TYPEHASH", [], [output("bytes32")], "view"),
  fn("MIN_CHALLENGE_WINDOW", [], [output("uint64")], "view"),
  fn("MIN_SETTLEMENT_BUFFER", [], [output("uint64")], "view"),
  fn("MARKET_KIND_CORE", [], [output("uint8")], "view"),
  fn("MARKET_KIND_POOL", [], [output("uint8")], "view"),
  fn("getProposal", [input("core", "address"), input("marketId", "uint256")], [PROPOSAL_TUPLE], "view"),
  fn(
    "previewClaimableBond",
    [input("core", "address"), input("marketId", "uint256"), input("account", "address")],
    [output("uint256")],
    "view",
  ),
  fn(
    "hashArbitrateDispute",
    [
      input("core", "address"),
      input("marketId", "uint256"),
      input("rulingOutcome", "uint8"),
      input("refundBothBonds", "bool"),
    ],
    [output("bytes32")],
    "view",
  ),
  fn(
    "proposeOutcome",
    [input("core", "address"), input("marketKind", "uint8"), input("marketId", "uint256"), input("proposedOutcome", "uint8")],
    [],
    "nonpayable",
  ),
  fn("challengeOutcome", [input("core", "address"), input("marketId", "uint256")], [], "nonpayable"),
  fn(
    "arbitrateDispute",
    [
      input("core", "address"),
      input("marketId", "uint256"),
      input("rulingOutcome", "uint8"),
      input("refundBothBonds", "bool"),
      input("signers", "address[]"),
      input("signatures", "bytes[]"),
    ],
    [],
    "nonpayable",
  ),
  fn(
    "claimBond",
    [input("core", "address"), input("marketId", "uint256"), input("recipient", "address")],
    [output("uint256")],
    "nonpayable",
  ),
];

export const AGGREGATOR_V3_ABI = [
  fn("decimals", [], [output("uint8")], "view"),
  fn("description", [], [output("string")], "view"),
  fn("version", [], [output("uint256")], "view"),
  fn(
    "getRoundData",
    [input("_roundId", "uint80")],
    [
      output("uint80", "roundId"),
      output("int256", "answer"),
      output("uint256", "startedAt"),
      output("uint256", "updatedAt"),
      output("uint80", "answeredInRound"),
    ],
    "view",
  ),
  fn(
    "latestRoundData",
    [],
    [
      output("uint80", "roundId"),
      output("int256", "answer"),
      output("uint256", "startedAt"),
      output("uint256", "updatedAt"),
      output("uint80", "answeredInRound"),
    ],
    "view",
  ),
];

export const IERC1271_ABI = [
  fn(
    "isValidSignature",
    [input("hash", "bytes32"), input("signature", "bytes")],
    [output("bytes4", "magicValue")],
    "view",
  ),
];

// PascalCase aliases aligned with the TypeScript modules.
export const OpenBetCoreABI = OPENBET_CORE_ABI;
export const OpenBetPoolABI = OPENBET_POOL_ABI;
export const SocialMultisigResolverABI = SOCIAL_MULTISIG_RESOLVER_ABI;
export const ChainlinkPriceResolverABI = CHAINLINK_PRICE_RESOLVER_ABI;
export const OptimisticBondResolverABI = OPTIMISTIC_BOND_RESOLVER_ABI;
export const AggregatorV3InterfaceABI = AGGREGATOR_V3_ABI;
export const IERC1271ABI = IERC1271_ABI;
