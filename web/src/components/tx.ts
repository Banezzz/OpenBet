import type { PublicClient, WalletClient } from "viem";

import { IERC20MetadataABI } from "../abi/IERC20Metadata";
import type { Address, Hex, TransactionReceipt } from "viem";

export async function waitForSuccessfulReceipt(
  publicClient: PublicClient,
  hash: Hex,
): Promise<TransactionReceipt> {
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") {
    throw new Error("Transaction reverted");
  }
  return receipt;
}

export async function isContractDeployed(
  publicClient: PublicClient,
  address: Address,
): Promise<boolean> {
  try {
    const bytecode = await publicClient.getBytecode({ address });
    return Boolean(bytecode && bytecode !== "0x");
  } catch {
    return false;
  }
}

/**
 * Safe two-step ERC-20 approval flow. When a non-zero allowance is smaller
 * than the requested amount, clears it to zero first for tokens like USDT that
 * reject direct non-zero-to-non-zero allowance changes.
 */
export async function ensureErc20Allowance(params: {
  walletClient: WalletClient;
  publicClient: PublicClient;
  token: Address;
  spender: Address;
  owner: Address;
  currentAllowance: bigint;
  needed: bigint;
}): Promise<void> {
  const { walletClient, publicClient, token, spender, owner, currentAllowance, needed } = params;
  if (currentAllowance >= needed) return;

  const approve = async (value: bigint) => {
    const hash = await walletClient.writeContract({
      account: owner,
      chain: walletClient.chain,
      address: token,
      abi: IERC20MetadataABI,
      functionName: "approve",
      args: [spender, value],
    });
    await waitForSuccessfulReceipt(publicClient, hash);
  };

  if (currentAllowance > 0n) {
    await approve(0n);
  }
  await approve(needed);
}
