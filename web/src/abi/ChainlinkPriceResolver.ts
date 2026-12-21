// Auto-generated from Foundry artifact ChainlinkPriceResolver.sol/ChainlinkPriceResolver.json via scripts/sync-abi.mjs. Do not edit manually.
export const ChainlinkPriceResolverABI = [
  {
    "type": "constructor",
    "inputs": [
      {
        "name": "sequencerUptimeFeed_",
        "type": "address",
        "internalType": "address"
      }
    ],
    "stateMutability": "nonpayable"
  },
  {
    "type": "function",
    "name": "SEQUENCER_UPTIME_FEED",
    "inputs": [],
    "outputs": [
      {
        "name": "",
        "type": "address",
        "internalType": "contract AggregatorV3Interface"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "validateConfig",
    "inputs": [
      {
        "name": "numOutcomes",
        "type": "uint8",
        "internalType": "uint8"
      },
      {
        "name": "expiry",
        "type": "uint64",
        "internalType": "uint64"
      },
      {
        "name": "resolveDeadline",
        "type": "uint64",
        "internalType": "uint64"
      },
      {
        "name": "resolverData",
        "type": "bytes",
        "internalType": "bytes"
      }
    ],
    "outputs": [],
    "stateMutability": "pure"
  },
  {
    "type": "function",
    "name": "verifyResolution",
    "inputs": [
      {
        "name": "ctx",
        "type": "tuple",
        "internalType": "struct BetTypes.ResolveContext",
        "components": [
          {
            "name": "core",
            "type": "address",
            "internalType": "address"
          },
          {
            "name": "marketId",
            "type": "uint256",
            "internalType": "uint256"
          },
          {
            "name": "numOutcomes",
            "type": "uint8",
            "internalType": "uint8"
          },
          {
            "name": "observationStart",
            "type": "uint64",
            "internalType": "uint64"
          },
          {
            "name": "expiry",
            "type": "uint64",
            "internalType": "uint64"
          },
          {
            "name": "resolveDeadline",
            "type": "uint64",
            "internalType": "uint64"
          }
        ]
      },
      {
        "name": "resolverData",
        "type": "bytes",
        "internalType": "bytes"
      },
      {
        "name": "proof",
        "type": "bytes",
        "internalType": "bytes"
      }
    ],
    "outputs": [
      {
        "name": "",
        "type": "uint8",
        "internalType": "uint8"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "error",
    "name": "ExpiryNotReached",
    "inputs": []
  },
  {
    "type": "error",
    "name": "InvalidMaxStaleness",
    "inputs": []
  },
  {
    "type": "error",
    "name": "InvalidNextRound",
    "inputs": []
  },
  {
    "type": "error",
    "name": "InvalidPriceFeed",
    "inputs": []
  },
  {
    "type": "error",
    "name": "InvalidRoundData",
    "inputs": []
  },
  {
    "type": "error",
    "name": "InvalidTargetPrice",
    "inputs": []
  },
  {
    "type": "error",
    "name": "InvalidTouchChallengeWindow",
    "inputs": []
  },
  {
    "type": "error",
    "name": "RoundOutsideWindow",
    "inputs": []
  },
  {
    "type": "error",
    "name": "SequencerDown",
    "inputs": []
  },
  {
    "type": "error",
    "name": "SequencerGracePeriodNotOver",
    "inputs": []
  },
  {
    "type": "error",
    "name": "StalePrice",
    "inputs": []
  },
  {
    "type": "error",
    "name": "TouchChallengeWindowActive",
    "inputs": []
  },
  {
    "type": "error",
    "name": "TouchConditionNotMet",
    "inputs": []
  },
  {
    "type": "error",
    "name": "UnsupportedOutcomeCount",
    "inputs": []
  }
] as const;
