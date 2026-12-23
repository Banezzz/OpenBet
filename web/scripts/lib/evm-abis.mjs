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

const ORDER_TUPLE = {
  name: "",
  type: "tuple",
  internalType: "struct BetTypes.Order",
  components: [
    { name: "maker", type: "address", internalType: "address" },
    { name: "token", type: "address", internalType: "address" },
    { name: "resolver", type: "address", internalType: "address" },
    { name: "gateSigner", type: "address", internalType: "address" },
    { name: "totalMakerStake", type: "uint256", internalType: "uint256" },
    { name: "totalTakerStake", type: "uint256", internalType: "uint256" },
    { name: "filledTakerStake", type: "uint256", internalType: "uint256" },
    { name: "matchedMakerStake", type: "uint256", internalType: "uint256" },
    { name: "minFillAmount", type: "uint256", internalType: "uint256" },
    { name: "maxFillPerUser", type: "uint256", internalType: "uint256" },
    { name: "fillCloseTime", type: "uint64", internalType: "uint64" },
    { name: "expiry", type: "uint64", internalType: "uint64" },
    { name: "resolveDeadline", type: "uint64", internalType: "uint64" },
    { name: "status", type: "uint8", internalType: "enum BetTypes.OrderStatus" },
    { name: "finalOutcome", type: "uint8", internalType: "uint8" },
    { name: "unmatchedWithdrawn", type: "bool", internalType: "bool" },
    { name: "fillerCount", type: "uint32", internalType: "uint32" },
    { name: "termsHash", type: "bytes32", internalType: "bytes32" },
    { name: "resolverData", type: "bytes", internalType: "bytes" },
  ],
};

const CREATE_BET_PARAMS_TUPLE = {
  name: "",
  type: "tuple",
  internalType: "struct IOpenBetCore.CreateBetParams",
  components: [
    { name: "taker", type: "address", internalType: "address" },
    { name: "token", type: "address", internalType: "address" },
    { name: "resolver", type: "address", internalType: "address" },
    { name: "makerStake", type: "uint256", internalType: "uint256" },
    { name: "takerStake", type: "uint256", internalType: "uint256" },
    { name: "acceptDeadline", type: "uint64", internalType: "uint64" },
    { name: "expiry", type: "uint64", internalType: "uint64" },
    { name: "resolveDeadline", type: "uint64", internalType: "uint64" },
    { name: "termsHash", type: "bytes32", internalType: "bytes32" },
    { name: "resolverData", type: "bytes", internalType: "bytes" },
  ],
};

const CREATE_ORDER_PARAMS_TUPLE = {
  name: "",
  type: "tuple",
  internalType: "struct IOpenBetOrder.CreateOrderParams",
  components: [
    { name: "token", type: "address", internalType: "address" },
    { name: "resolver", type: "address", internalType: "address" },
    { name: "gateSigner", type: "address", internalType: "address" },
    { name: "totalMakerStake", type: "uint256", internalType: "uint256" },
    { name: "totalTakerStake", type: "uint256", internalType: "uint256" },
    { name: "minFillAmount", type: "uint256", internalType: "uint256" },
    { name: "maxFillPerUser", type: "uint256", internalType: "uint256" },
    { name: "fillCloseTime", type: "uint64", internalType: "uint64" },
    { name: "expiry", type: "uint64", internalType: "uint64" },
    { name: "resolveDeadline", type: "uint64", internalType: "uint64" },
    { name: "termsHash", type: "bytes32", internalType: "bytes32" },
    { name: "resolverData", type: "bytes", internalType: "bytes" },
  ],
};

const PERMIT_PARAMS_TUPLE = {
  name: "",
  type: "tuple",
  internalType: "struct IOpenBetNativeRouter.PermitParams",
  components: [
    { name: "value", type: "uint256", internalType: "uint256" },
    { name: "deadline", type: "uint256", internalType: "uint256" },
    { name: "v", type: "uint8", internalType: "uint8" },
    { name: "r", type: "bytes32", internalType: "bytes32" },
    { name: "s", type: "bytes32", internalType: "bytes32" },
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
  fn("MARKET_KIND_ORDER", [], [output("uint8")], "view"),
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

export const OPENBET_ORDER_ABI = [
  fn("DOMAIN_SEPARATOR", [], [output("bytes32")], "view"),
  fn("ORDER_INVITE_TYPEHASH", [], [output("bytes32")], "view"),
  fn("TRUSTED_ROUTER", [], [output("address")], "view"),
  fn("WETH", [], [output("address")], "view"),
  fn("USDC", [], [output("address")], "view"),
  fn("USDT", [], [output("address")], "view"),
  fn("nextOrderId", [], [output("uint256")], "view"),
  fn("getOrder", [input("orderId", "uint256")], [ORDER_TUPLE], "view"),
  fn("userFill", [input("orderId", "uint256"), input("user", "address")], [output("uint256")], "view"),
  fn(
    "userMatchedMaker",
    [input("orderId", "uint256"), input("user", "address")],
    [output("uint256")],
    "view",
  ),
  fn("claimed", [input("orderId", "uint256"), input("account", "address")], [output("bool")], "view"),
  fn("hasStake", [input("marketId", "uint256"), input("account", "address")], [output("bool")], "view"),
  fn("isSupportedToken", [input("token", "address")], [output("bool")], "view"),
  fn(
    "hashOrderInvite",
    [input("orderId", "uint256"), input("filler", "address"), input("deadline", "uint256")],
    [output("bytes32")],
    "view",
  ),
  fn("createOrder", [CREATE_ORDER_PARAMS_TUPLE], [output("uint256", "orderId")], "nonpayable"),
  fn(
    "createOrderFromRouter",
    [input("maker", "address"), CREATE_ORDER_PARAMS_TUPLE],
    [output("uint256", "orderId")],
    "nonpayable",
  ),
  fn(
    "fillOrder",
    [
      input("orderId", "uint256"),
      input("fillAmount", "uint256"),
      input("gateDeadline", "uint256"),
      input("gateSig", "bytes"),
    ],
    [],
    "nonpayable",
  ),
  fn(
    "fillOrderFromRouter",
    [
      input("filler", "address"),
      input("orderId", "uint256"),
      input("fillAmount", "uint256"),
      input("gateDeadline", "uint256"),
      input("gateSig", "bytes"),
    ],
    [],
    "nonpayable",
  ),
  fn("cancelOrder", [input("orderId", "uint256"), input("recipient", "address")], [], "nonpayable"),
  fn(
    "cancelOrderFromRouter",
    [input("maker", "address"), input("orderId", "uint256"), input("recipient", "address")],
    [],
    "nonpayable",
  ),
  fn("voidUnmatchedOrder", [input("orderId", "uint256")], [], "nonpayable"),
  fn("withdrawUnmatched", [input("orderId", "uint256"), input("recipient", "address")], [], "nonpayable"),
  fn(
    "withdrawUnmatchedFromRouter",
    [input("maker", "address"), input("orderId", "uint256"), input("recipient", "address")],
    [],
    "nonpayable",
  ),
  fn("resolve", [input("orderId", "uint256"), input("proof", "bytes")], [], "nonpayable"),
  fn("triggerTimeoutVoid", [input("orderId", "uint256")], [], "nonpayable"),
  fn("claim", [input("orderId", "uint256"), input("recipient", "address")], [], "nonpayable"),
  fn(
    "claimFromRouter",
    [input("account", "address"), input("orderId", "uint256"), input("recipient", "address")],
    [],
    "nonpayable",
  ),
  event("OrderCreated", [
    { name: "orderId", type: "uint256", indexed: true, internalType: "uint256" },
    { name: "maker", type: "address", indexed: true, internalType: "address" },
    { name: "token", type: "address", indexed: false, internalType: "address" },
    { name: "resolver", type: "address", indexed: false, internalType: "address" },
    { name: "gateSigner", type: "address", indexed: false, internalType: "address" },
    { name: "totalMakerStake", type: "uint256", indexed: false, internalType: "uint256" },
    { name: "totalTakerStake", type: "uint256", indexed: false, internalType: "uint256" },
    { name: "minFillAmount", type: "uint256", indexed: false, internalType: "uint256" },
    { name: "maxFillPerUser", type: "uint256", indexed: false, internalType: "uint256" },
    { name: "fillCloseTime", type: "uint64", indexed: false, internalType: "uint64" },
    { name: "expiry", type: "uint64", indexed: false, internalType: "uint64" },
    { name: "resolveDeadline", type: "uint64", indexed: false, internalType: "uint64" },
    { name: "termsHash", type: "bytes32", indexed: false, internalType: "bytes32" },
  ]),
  event("OrderFilled", [
    { name: "orderId", type: "uint256", indexed: true, internalType: "uint256" },
    { name: "filler", type: "address", indexed: true, internalType: "address" },
    { name: "fillAmount", type: "uint256", indexed: false, internalType: "uint256" },
    { name: "matchedMakerSlice", type: "uint256", indexed: false, internalType: "uint256" },
    { name: "filledTakerStake", type: "uint256", indexed: false, internalType: "uint256" },
    { name: "matchedMakerStake", type: "uint256", indexed: false, internalType: "uint256" },
  ]),
  event("OrderCancelled", [
    { name: "orderId", type: "uint256", indexed: true, internalType: "uint256" },
    { name: "maker", type: "address", indexed: true, internalType: "address" },
    { name: "recipient", type: "address", indexed: false, internalType: "address" },
    { name: "refundAmount", type: "uint256", indexed: false, internalType: "uint256" },
  ]),
  event("OrderResolved", [
    { name: "orderId", type: "uint256", indexed: true, internalType: "uint256" },
    { name: "outcome", type: "uint8", indexed: false, internalType: "uint8" },
    { name: "resolutionPath", type: "uint8", indexed: false, internalType: "uint8" },
  ]),
  event("OrderUnmatchedWithdrawn", [
    { name: "orderId", type: "uint256", indexed: true, internalType: "uint256" },
    { name: "maker", type: "address", indexed: true, internalType: "address" },
    { name: "recipient", type: "address", indexed: false, internalType: "address" },
    { name: "amount", type: "uint256", indexed: false, internalType: "uint256" },
  ]),
  event("OrderClaimed", [
    { name: "orderId", type: "uint256", indexed: true, internalType: "uint256" },
    { name: "account", type: "address", indexed: true, internalType: "address" },
    { name: "recipient", type: "address", indexed: true, internalType: "address" },
    { name: "amount", type: "uint256", indexed: false, internalType: "uint256" },
  ]),
];

export const OPENBET_NATIVE_ROUTER_ABI = [
  fn("WETH", [], [output("address")], "view"),
  fn("CORE", [], [output("address")], "view"),
  fn("POOL", [], [output("address")], "view"),
  fn("ORDER", [], [output("address")], "view"),
  fn("OPTIMISTIC_RESOLVER", [], [output("address")], "view"),
  fn(
    "createBetWithPermit",
    [CREATE_BET_PARAMS_TUPLE, PERMIT_PARAMS_TUPLE],
    [output("uint256", "betId")],
    "nonpayable",
  ),
  fn("acceptBetWithPermit", [input("betId", "uint256"), PERMIT_PARAMS_TUPLE], [], "nonpayable"),
  fn(
    "placeBetWithPermit",
    [
      input("poolId", "uint256"),
      input("outcomeId", "uint8"),
      input("amount", "uint256"),
      input("gateDeadline", "uint256"),
      input("gateSig", "bytes"),
      PERMIT_PARAMS_TUPLE,
    ],
    [],
    "nonpayable",
  ),
  fn(
    "createOrderWithPermit",
    [CREATE_ORDER_PARAMS_TUPLE, PERMIT_PARAMS_TUPLE],
    [output("uint256", "orderId")],
    "nonpayable",
  ),
  fn(
    "fillOrderWithPermit",
    [
      input("orderId", "uint256"),
      input("fillAmount", "uint256"),
      input("gateDeadline", "uint256"),
      input("gateSig", "bytes"),
      PERMIT_PARAMS_TUPLE,
    ],
    [],
    "nonpayable",
  ),
  fn(
    "proposeOutcomeWithPermit",
    [
      input("core", "address"),
      input("marketKind", "uint8"),
      input("marketId", "uint256"),
      input("proposedOutcome", "uint8"),
      PERMIT_PARAMS_TUPLE,
    ],
    [],
    "nonpayable",
  ),
  fn(
    "challengeWithPermit",
    [input("core", "address"), input("marketId", "uint256"), PERMIT_PARAMS_TUPLE],
    [],
    "nonpayable",
  ),
  fn("createBetWithEth", [CREATE_BET_PARAMS_TUPLE], [output("uint256", "betId")], "payable"),
  fn("acceptBetWithEth", [input("betId", "uint256")], [], "payable"),
  fn(
    "placeBetWithEth",
    [
      input("poolId", "uint256"),
      input("outcomeId", "uint8"),
      input("gateDeadline", "uint256"),
      input("gateSig", "bytes"),
    ],
    [],
    "payable",
  ),
  fn("createOrderWithEth", [CREATE_ORDER_PARAMS_TUPLE], [output("uint256", "orderId")], "payable"),
  fn(
    "fillOrderWithEth",
    [input("orderId", "uint256"), input("gateDeadline", "uint256"), input("gateSig", "bytes")],
    [],
    "payable",
  ),
  fn(
    "proposeOutcomeWithEth",
    [
      input("core", "address"),
      input("marketKind", "uint8"),
      input("marketId", "uint256"),
      input("proposedOutcome", "uint8"),
    ],
    [],
    "payable",
  ),
  fn("challengeWithEth", [input("core", "address"), input("marketId", "uint256")], [], "payable"),
  fn("cancelBetWithEth", [input("betId", "uint256"), input("recipient", "address")], [], "nonpayable"),
  fn("claimBetWithEth", [input("betId", "uint256"), input("recipient", "address")], [], "nonpayable"),
  fn("claimPoolWithEth", [input("poolId", "uint256"), input("recipient", "address")], [], "nonpayable"),
  fn("cancelOrderWithEth", [input("orderId", "uint256"), input("recipient", "address")], [], "nonpayable"),
  fn(
    "withdrawUnmatchedOrderWithEth",
    [input("orderId", "uint256"), input("recipient", "address")],
    [],
    "nonpayable",
  ),
  fn("claimOrderWithEth", [input("orderId", "uint256"), input("recipient", "address")], [], "nonpayable"),
  fn(
    "claimOptimisticBondWithEth",
    [input("core", "address"), input("marketId", "uint256"), input("recipient", "address")],
    [],
    "nonpayable",
  ),
];

export const IERC20_PERMIT_MINIMAL_ABI = [
  fn("DOMAIN_SEPARATOR", [], [output("bytes32")], "view"),
  fn("nonces", [input("owner", "address")], [output("uint256")], "view"),
  fn(
    "permit",
    [
      input("owner", "address"),
      input("spender", "address"),
      input("value", "uint256"),
      input("deadline", "uint256"),
      input("v", "uint8"),
      input("r", "bytes32"),
      input("s", "bytes32"),
    ],
    [],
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
export const OpenBetOrderABI = OPENBET_ORDER_ABI;
export const OpenBetNativeRouterABI = OPENBET_NATIVE_ROUTER_ABI;
export const IERC20PermitMinimalABI = IERC20_PERMIT_MINIMAL_ABI;
export const SocialMultisigResolverABI = SOCIAL_MULTISIG_RESOLVER_ABI;
export const ChainlinkPriceResolverABI = CHAINLINK_PRICE_RESOLVER_ABI;
export const OptimisticBondResolverABI = OPTIMISTIC_BOND_RESOLVER_ABI;
export const AggregatorV3InterfaceABI = AGGREGATOR_V3_ABI;
export const IERC1271ABI = IERC1271_ABI;
