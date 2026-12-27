import type {
  Abi,
  Account,
  Chain,
  ContractFunctionArgs,
  ContractFunctionName,
  PublicClient,
  Transport,
  WalletClient,
  WriteContractParameters,
} from "viem";

import { IERC20MetadataABI } from "../abi/IERC20Metadata";
import { extractKnownOpenBetRevert } from "../lib/errors";
import {
  beginTrackedTx,
  buildEvmTxExplorerUrl,
  safelyTrack,
  settleTrackedTx,
} from "../lib/tx-tracker";
import { recordSimulationBlock } from "../lib/ux-metrics";
import type { Address, Hex, TransactionReceipt } from "viem";

/**
 * Reverts that a simulation can report spuriously right after a just-confirmed
 * approval or wrap, when the RPC node serving `eth_call` still lags behind the
 * block that contained it. They never block the wallet prompt.
 */
export const SIMULATION_LAG_TOLERANT_ERRORS: ReadonlySet<string> = new Set([
  "ERC20InsufficientAllowance",
  "ERC20InsufficientBalance",
  "SafeERC20FailedOperation",
]);

export type SimulationVerdict =
  | { readonly action: "block"; readonly errorName: string }
  | { readonly action: "proceed" };

/**
 * Decides what a failed pre-send simulation means. Only a decoded OpenBet /
 * resolver / router custom error is a trustworthy rejection (`block`): the
 * caller throws it so `decodeOpenBetError` shows the localized reason and the
 * wallet never opens. Lag-prone ERC-20 errors, Solidity `Error`/`Panic`,
 * undecodable reverts and transport failures `proceed` to the wallet.
 */
export function classifySimulationFailure(error: unknown): SimulationVerdict {
  const decoded = extractKnownOpenBetRevert(error);
  if (!decoded || SIMULATION_LAG_TOLERANT_ERRORS.has(decoded.errorName)) {
    return { action: "proceed" };
  }
  return { action: "block", errorName: decoded.errorName };
}

type SimulationClient = Pick<PublicClient, "simulateContract" | "call">;

/**
 * Runs `simulateContract` with the exact call that is about to be signed, then
 * forwards the ORIGINAL params to `walletClient.writeContract`. Simulation
 * failures only abort the write when `classifySimulationFailure` returns
 * `block`; everything else falls through to the wallet unchanged.
 */
export async function simulateAndWriteContract<
  chain extends Chain | undefined,
  account extends Account | undefined,
  const abi extends Abi | readonly unknown[],
  functionName extends ContractFunctionName<abi, "nonpayable" | "payable">,
  args extends ContractFunctionArgs<abi, "nonpayable" | "payable", functionName>,
  chainOverride extends Chain | undefined = undefined,
>(
  publicClient: SimulationClient,
  walletClient: WalletClient<Transport, chain, account>,
  params: WriteContractParameters<abi, functionName, args, chain, account, chainOverride>,
): Promise<Hex> {
  const loose = params as unknown as {
    address: Address;
    abi: Abi;
    functionName: string;
    args?: readonly unknown[];
    value?: bigint;
    dataSuffix?: Hex;
    account?: Account | Address | null;
  };
  const account = loose.account ?? walletClient.account ?? undefined;
  try {
    await publicClient.simulateContract({
      address: loose.address,
      abi: loose.abi,
      functionName: loose.functionName,
      ...(loose.args !== undefined ? { args: loose.args } : {}),
      ...(loose.value !== undefined ? { value: loose.value } : {}),
      ...(loose.dataSuffix !== undefined ? { dataSuffix: loose.dataSuffix } : {}),
      ...(account ? { account } : {}),
    } as unknown as Parameters<PublicClient["simulateContract"]>[0]);
  } catch (error) {
    const verdict = classifySimulationFailure(error);
    if (verdict.action === "block") {
      safelyTrack(() => recordSimulationBlock(verdict.errorName));
      throw error;
    }
  }
  return walletClient.writeContract(params);
}

/**
 * `eth_call` pre-flight for raw calldata sends (e.g. OpenBetNativeRouter
 * planned calls). Throws only on a `block` verdict; otherwise resolves so the
 * caller proceeds to `sendTransaction` with its original arguments.
 */
export async function preflightEvmCall(
  publicClient: SimulationClient,
  call: { account: Address; to: Address; data: Hex; value?: bigint },
): Promise<void> {
  try {
    await publicClient.call({
      account: call.account,
      to: call.to,
      data: call.data,
      ...(call.value !== undefined ? { value: call.value } : {}),
    });
  } catch (error) {
    const verdict = classifySimulationFailure(error);
    if (verdict.action === "block") {
      safelyTrack(() => recordSimulationBlock(verdict.errorName));
      throw error;
    }
  }
}

/**
 * Waits for a receipt and fails on revert. Every awaited hash is also reported
 * to the global transaction tracker so the toaster can show its progress.
 */
export async function waitForSuccessfulReceipt(
  publicClient: PublicClient,
  hash: Hex,
): Promise<TransactionReceipt> {
  const chain = publicClient.chain;
  const trackId = safelyTrack(() =>
    beginTrackedTx({
      family: "evm",
      hash,
      ...(chain ? { chainId: chain.id, networkName: chain.name } : {}),
      explorerUrl: buildEvmTxExplorerUrl(chain, hash),
    }),
  );
  let receipt: TransactionReceipt;
  try {
    receipt = await publicClient.waitForTransactionReceipt({ hash });
  } catch (error) {
    if (trackId) safelyTrack(() => settleTrackedTx(trackId, "failed", { failure: "unconfirmed" }));
    throw error;
  }
  if (receipt.status !== "success") {
    if (trackId) safelyTrack(() => settleTrackedTx(trackId, "failed", { failure: "reverted" }));
    throw new Error("Transaction reverted");
  }
  if (trackId) safelyTrack(() => settleTrackedTx(trackId, "success"));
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
    const hash = await simulateAndWriteContract(publicClient, walletClient, {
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
