import {
  arbitrum,
  arbitrumSepolia,
  base,
  baseSepolia,
  foundry,
  mainnet,
  optimism,
  optimismSepolia,
  sepolia,
} from "viem/chains";

import { readPublicEnv, type EnvRecord } from "./env";

/** All EVM networks supported by the v1 deployment registry, in display order. */
export const SUPPORTED_CHAINS = [
  base,
  arbitrum,
  optimism,
  mainnet,
  baseSepolia,
  arbitrumSepolia,
  optimismSepolia,
  sepolia,
  foundry,
] as const;

export type SupportedChain = (typeof SUPPORTED_CHAINS)[number];
export type SupportedChainId = SupportedChain["id"];

export const SUPPORTED_CHAIN_IDS: readonly SupportedChainId[] = SUPPORTED_CHAINS.map((chain) => chain.id);

/** Finds a supported chain definition by chain id. */
export function getSupportedChain(chainId: number): SupportedChain | undefined {
  return SUPPORTED_CHAINS.find((chain) => chain.id === chainId);
}

export function isSupportedChainId(chainId: number): chainId is SupportedChainId {
  return SUPPORTED_CHAINS.some((chain) => chain.id === chainId);
}

/**
 * Returns the per-chain RPC endpoint. An explicit NEXT_PUBLIC_RPC_URL_<chainId>
 * always wins; otherwise the chain's canonical public (or localhost for Anvil)
 * endpoint from viem/chains is used.
 */
export function getChainRpcUrl(chainId: number, env: EnvRecord = readPublicEnv()): string {
  const configured = env[`NEXT_PUBLIC_RPC_URL_${chainId}`]?.trim();
  if (configured) return configured;

  const chain = getSupportedChain(chainId);
  if (!chain) {
    throw new Error(`Unsupported chain id: ${chainId}`);
  }

  const fallback = chain.rpcUrls.default.http[0];
  if (!fallback) {
    throw new Error(`No default RPC URL configured for chain id: ${chainId}`);
  }
  return fallback;
}
