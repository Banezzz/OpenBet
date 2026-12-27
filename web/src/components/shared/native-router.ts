"use client";

import { useEffect, useState } from "react";
import type { Address, PublicClient, TransactionReceipt, WalletClient } from "viem";

import {
  buildErc20PermitTypedData,
  resolveErc20PermitDomain,
  splitPermitSignature,
  verifyNativeRouterBinding,
  type NativeRouterTargetKind,
  type PlannedEvmCall,
  type SplitPermitSignature,
} from "../../lib";
import { isContractDeployed, preflightEvmCall, waitForSuccessfulReceipt } from "../tx";

export interface CheckNativeRouterBindingParams {
  publicClient: PublicClient | null | undefined;
  routerAddress: string | null | undefined;
  weth9Address: string | null | undefined;
  targetKind: NativeRouterTargetKind;
  targetAddress: string | null | undefined;
}

/**
 * Verifies the immutable bidirectional OpenBetNativeRouter binding at
 * execution time. Any missing dependency, mismatch, or RPC revert fails closed.
 */
export async function checkNativeRouterBinding(
  params: CheckNativeRouterBindingParams,
): Promise<boolean> {
  if (!params || typeof params !== "object") return false;
  const { publicClient, routerAddress, weth9Address, targetKind, targetAddress } = params;
  if (!publicClient || !routerAddress || !weth9Address || !targetAddress) return false;
  if (typeof publicClient.readContract !== "function") return false;
  try {
    return await verifyNativeRouterBinding({
      publicClient,
      routerAddress,
      expectedWeth: weth9Address,
      targetKind,
      targetAddress,
    });
  } catch {
    return false;
  }
}

export interface UseNativeRouterBindingParams {
  publicClient: PublicClient | null | undefined;
  routerAddress: string | null | undefined;
  weth9Address: string | null | undefined;
  targetKind: NativeRouterTargetKind;
  targetAddress: string | null | undefined;
}

/** Reactive UI mirror of `checkNativeRouterBinding` (fails closed while pending). */
export function useNativeRouterBinding(params: UseNativeRouterBindingParams): boolean {
  const { publicClient, routerAddress, weth9Address, targetKind, targetAddress } = params;
  const [verified, setVerified] = useState(false);

  useEffect(() => {
    let cancelled = false;
    if (
      !publicClient ||
      typeof publicClient.readContract !== "function" ||
      !routerAddress ||
      !weth9Address ||
      !targetAddress
    ) {
      setVerified(false);
      return;
    }
    setVerified(false);
    void checkNativeRouterBinding({
      publicClient,
      routerAddress,
      weth9Address,
      targetKind,
      targetAddress,
    })
      .then((ok) => {
        if (!cancelled) setVerified(ok);
      })
      .catch(() => {
        if (!cancelled) setVerified(false);
      });
    return () => {
      cancelled = true;
    };
  }, [publicClient, routerAddress, weth9Address, targetKind, targetAddress]);

  return verified;
}

/** Returns a short-lived permit deadline anchored to chain time when available. */
export function getPermitDeadline(chainNow?: bigint | null): bigint {
  const base =
    chainNow !== null && chainNow !== undefined
      ? chainNow
      : BigInt(Math.floor(Date.now() / 1000));
  return base + 3600n;
}

export interface SignEip2612PermitParams {
  publicClient: PublicClient;
  walletClient: WalletClient;
  chainId: number;
  tokenAddress: Address;
  owner: Address;
  spender: Address;
  value: bigint;
  deadline: bigint;
}

/**
 * Signs an exact-value EIP-2612 permit for OpenBetNativeRouter. Returns null
 * for smart-contract wallets, unsupported tokens (e.g. USDT), or non-65-byte
 * signatures so callers fall back cleanly to approve/batch flows.
 */
export async function signEip2612Permit(
  params: SignEip2612PermitParams,
): Promise<SplitPermitSignature | null> {
  const {
    publicClient,
    walletClient,
    chainId,
    tokenAddress,
    owner,
    spender,
    value,
    deadline,
  } = params;
  if (!publicClient || typeof publicClient.readContract !== "function") return null;
  if (!walletClient || typeof walletClient.signTypedData !== "function") return null;

  const deployed = await isContractDeployed(publicClient, owner);
  if (deployed) return null;

  const resolved = await resolveErc20PermitDomain({
    publicClient,
    tokenAddress,
    owner,
    chainId,
  });
  if (!resolved) return null;

  const typed = buildErc20PermitTypedData({
    domain: resolved,
    owner,
    spender,
    value,
    nonce: resolved.nonce,
    deadline,
  });
  const signature = await walletClient.signTypedData({
    account: owner,
    domain: typed.domain,
    types: typed.types,
    primaryType: typed.primaryType,
    message: typed.message,
  });
  return splitPermitSignature(signature, value, deadline);
}

/** Sends a single planned call (native value included) and awaits success. */
export async function sendPlannedCall(params: {
  walletClient: WalletClient;
  publicClient: PublicClient;
  account: Address;
  call: PlannedEvmCall;
}): Promise<TransactionReceipt> {
  const { walletClient, publicClient, account, call } = params;
  await preflightEvmCall(publicClient, {
    account,
    to: call.to,
    data: call.data,
    ...(call.value !== undefined ? { value: BigInt(call.value) } : {}),
  });
  const hash = await walletClient.sendTransaction({
    account,
    chain: walletClient.chain,
    to: call.to,
    data: call.data,
    ...(call.value !== undefined ? { value: BigInt(call.value) } : {}),
  });
  return waitForSuccessfulReceipt(publicClient, hash);
}
