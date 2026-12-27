"use client";

import React, { useEffect, useSyncExternalStore } from "react";
import type { Address } from "viem";
import { useAccount, usePublicClient } from "wagmi";

import { useI18n } from "../Providers";
import { InlineAlert } from "../ui";

export type AccountCodeStatus = "unknown" | "deployed" | "undeployed";

/** `eth_getCode` result → deployment status; an empty result means no contract. */
export function classifyAccountCode(code: string | null | undefined): AccountCodeStatus {
  if (code === undefined || code === null) return "undeployed";
  return /^0x0*$/i.test(code.trim()) ? "undeployed" : "deployed";
}

/**
 * Connectors whose accounts can be counterfactual smart contracts. EOAs also
 * have no code, so the code check alone would flag every extension wallet.
 */
export function isSmartWalletConnector(
  connector: { type?: string; id?: string } | null | undefined,
): boolean {
  return connector?.type === "coinbaseWallet";
}

const codeStatusCache = new Map<string, AccountCodeStatus>();
const listeners = new Set<() => void>();

function setCodeStatus(key: string, status: AccountCodeStatus) {
  if (codeStatusCache.get(key) === status) return;
  codeStatusCache.set(key, status);
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Warns before an offline EIP-712 signature when the connected smart wallet has
 * no code on `chainId`. OpenZeppelin `SignatureChecker` does not unwrap ERC-6492,
 * so such a signature cannot verify on-chain until the wallet is deployed by its
 * first transaction. Uses an external store instead of component state.
 */
export function UndeployedSmartWalletAlert({ chainId }: { chainId: number }) {
  const { dict } = useI18n();
  const account = useAccount();
  const publicClient = usePublicClient({ chainId });
  const address: Address | undefined = account?.address;
  const key =
    address && isSmartWalletConnector(account?.connector)
      ? `${chainId}:${address.toLowerCase()}`
      : null;
  const status = useSyncExternalStore(
    subscribe,
    () => (key ? (codeStatusCache.get(key) ?? "unknown") : "unknown"),
    () => "unknown" as AccountCodeStatus,
  );

  useEffect(() => {
    // A deployed account stays deployed; anything else is checked again.
    if (!key || !address || codeStatusCache.get(key) === "deployed") return;
    if (!publicClient || typeof publicClient.getCode !== "function") return;
    let cancelled = false;
    publicClient
      .getCode({ address })
      .then((code) => {
        if (!cancelled) setCodeStatus(key, classifyAccountCode(code));
      })
      .catch(() => {
        // Unknown status shows nothing; the post-signature ERC-6492 check still applies.
      });
    return () => {
      cancelled = true;
    };
  }, [key, address, publicClient]);

  if (status !== "undeployed") return null;
  return (
    <InlineAlert tone="warn" title={dict.smartWallet.undeployedTitle}>
      {dict.smartWallet.undeployedBody}
    </InlineAlert>
  );
}
