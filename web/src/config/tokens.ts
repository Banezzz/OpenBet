import { getAddress, isAddress, zeroAddress, type Address } from "viem";

import type { ResolvedDeployment } from "./deployments";
import { CANONICAL_WETH9_ADDRESSES, getCanonicalWeth9Address } from "../lib/evm-batch";
import { WSOL_MINT } from "../solana/wsol";
import type { SolanaCluster } from "./solana";

export interface SupportedEvmCollateralSet {
  readonly weth: Address | null;
  readonly usdc: Address | null;
  readonly usdt: Address | null;
  readonly isLocalMocks: boolean;
}

export interface OnChainEvmCollateralTokens {
  readonly weth?: string | null;
  readonly usdc?: string | null;
  readonly usdt?: string | null;
}

const COLLATERAL_ALLOWLIST_ABI = [
  {
    type: "function",
    name: "WETH",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "address" }],
  },
  {
    type: "function",
    name: "USDC",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "address" }],
  },
  {
    type: "function",
    name: "USDT",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "address" }],
  },
] as const;

export interface SupportedSolanaCollateralSet {
  readonly sol: string;
  readonly usdc: string;
  readonly usdt: string;
}

export const CANONICAL_EVM_USDC_ADDRESSES: Readonly<Record<number, Address>> = Object.freeze({
  1: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
  8453: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  42161: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831",
  10: "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85",
  11155111: "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238",
  84532: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
  421614: "0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d",
  11155420: "0x5fd84259d66Cd46123540766Be93DFE6D43130D7",
});

export const CANONICAL_EVM_USDT_ADDRESSES: Readonly<Record<number, Address>> = Object.freeze({
  1: "0xdAC17F958D2ee523a2206206994597C13D831ec7",
  8453: "0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2",
  42161: "0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9",
  10: "0x94b008aA00579c1307B0EF2c499aD98a8ce58e58",
  11155111: "0xaA8E23Fb1079EA71e0a56F48a2aA51851D8433D0",
});

export const SOLANA_USDC_MAINNET_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const SOLANA_USDT_MAINNET_MINT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
export const SOLANA_USDC_DEVNET_MINT = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";
export const SOLANA_USDT_DEVNET_MINT = "EJwZgeZrdC8TXTQbQBoL6bfuAnFUUy1PVCMB4DYPzVaS";

function parseNonZeroAddress(value: string | null | undefined): Address | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || !isAddress(trimmed)) return null;
  try {
    const checksummed = getAddress(trimmed);
    return checksummed === zeroAddress ? null : checksummed;
  } catch {
    return null;
  }
}

export async function readOnChainSupportedEvmTokens(
  publicClient: {
    readContract: (args: {
      address: Address;
      abi: typeof COLLATERAL_ALLOWLIST_ABI;
      functionName: "WETH" | "USDC" | "USDT";
    }) => Promise<unknown>;
  } | null | undefined,
  contractAddress: string | null | undefined,
): Promise<OnChainEvmCollateralTokens | null> {
  const contract = parseNonZeroAddress(contractAddress);
  if (!publicClient || !contract) return null;
  try {
    const [rawWeth, rawUsdc, rawUsdt] = await Promise.all([
      publicClient.readContract({
        address: contract,
        abi: COLLATERAL_ALLOWLIST_ABI,
        functionName: "WETH",
      }),
      publicClient.readContract({
        address: contract,
        abi: COLLATERAL_ALLOWLIST_ABI,
        functionName: "USDC",
      }),
      publicClient.readContract({
        address: contract,
        abi: COLLATERAL_ALLOWLIST_ABI,
        functionName: "USDT",
      }),
    ]);
    return {
      weth: typeof rawWeth === "string" ? parseNonZeroAddress(rawWeth) : null,
      usdc: typeof rawUsdc === "string" ? parseNonZeroAddress(rawUsdc) : null,
      usdt: typeof rawUsdt === "string" ? parseNonZeroAddress(rawUsdt) : null,
    };
  } catch {
    return null;
  }
}

export function getSupportedEvmTokens(
  chainId: number,
  resolvedDeployment?: ResolvedDeployment,
  onChainTokens?: OnChainEvmCollateralTokens | null,
): SupportedEvmCollateralSet {
  if (onChainTokens) {
    const weth = parseNonZeroAddress(onChainTokens.weth);
    const usdc = parseNonZeroAddress(onChainTokens.usdc);
    const usdt = parseNonZeroAddress(onChainTokens.usdt);
    if (weth || usdc || usdt) {
      return {
        weth,
        usdc,
        usdt,
        isLocalMocks: chainId === 31337,
      };
    }
  }
  if (chainId === 31337) {
    return {
      weth: getCanonicalWeth9Address(chainId, resolvedDeployment),
      usdc: parseNonZeroAddress(resolvedDeployment?.samples?.usdc),
      usdt: parseNonZeroAddress(resolvedDeployment?.samples?.usdt),
      isLocalMocks: true,
    };
  }
  return {
    weth: CANONICAL_WETH9_ADDRESSES[chainId] ?? null,
    usdc: CANONICAL_EVM_USDC_ADDRESSES[chainId] ?? null,
    usdt: CANONICAL_EVM_USDT_ADDRESSES[chainId] ?? null,
    isLocalMocks: false,
  };
}

/**
 * Validates whether `token` is in the `{ETH/WETH9, USDC, USDT}` allowlist for `chainId`.
 * When running against Local Anvil (`31337`) without synced local mock samples (e.g. a custom
 * runtime override in Settings), defers to the deployed contract's immutable `isSupportedToken`.
 */
export function isSupportedEvmToken(
  chainId: number,
  token: string | null | undefined,
  resolvedDeployment?: ResolvedDeployment,
  onChainTokens?: OnChainEvmCollateralTokens | null,
): boolean {
  const normalized = parseNonZeroAddress(token);
  if (!normalized) return false;
  const set = getSupportedEvmTokens(chainId, resolvedDeployment, onChainTokens);
  if (chainId === 31337 && !set.weth && !set.usdc && !set.usdt) {
    return true;
  }
  const lower = normalized.toLowerCase();
  return (
    (set.weth !== null && set.weth.toLowerCase() === lower) ||
    (set.usdc !== null && set.usdc.toLowerCase() === lower) ||
    (set.usdt !== null && set.usdt.toLowerCase() === lower)
  );
}

export function getSupportedSolanaMints(cluster: SolanaCluster): SupportedSolanaCollateralSet {
  if (cluster === "devnet") {
    return {
      sol: WSOL_MINT,
      usdc: SOLANA_USDC_DEVNET_MINT,
      usdt: SOLANA_USDT_DEVNET_MINT,
    };
  }
  return {
    sol: WSOL_MINT,
    usdc: SOLANA_USDC_MAINNET_MINT,
    usdt: SOLANA_USDT_MAINNET_MINT,
  };
}

export function isSupportedSolanaMint(
  cluster: SolanaCluster,
  mint: string | null | undefined,
): boolean {
  if (typeof mint !== "string" || mint.trim() === "") return false;
  const trimmed = mint.trim();
  if (cluster === "devnet") {
    return (
      trimmed === WSOL_MINT ||
      trimmed === SOLANA_USDC_DEVNET_MINT ||
      trimmed === SOLANA_USDT_DEVNET_MINT ||
      trimmed === SOLANA_USDC_MAINNET_MINT ||
      trimmed === SOLANA_USDT_MAINNET_MINT
    );
  }
  return (
    trimmed === WSOL_MINT ||
    trimmed === SOLANA_USDC_MAINNET_MINT ||
    trimmed === SOLANA_USDT_MAINNET_MINT
  );
}
