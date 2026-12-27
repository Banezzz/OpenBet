import { describe, expect, it, vi } from "vitest";
import {
  CallExecutionError,
  ContractFunctionExecutionError,
  ContractFunctionRevertedError,
  HttpRequestError,
  RawContractError,
  encodeErrorResult,
  type Abi,
  type Hex,
  type PublicClient,
  type WalletClient,
} from "viem";

import { IERC20ErrorsABI } from "../abi/IERC20Errors";
import { IERC20MetadataABI } from "../abi/IERC20Metadata";
import { OpenBetCoreABI } from "../abi/OpenBetCore";
import { SocialMultisigResolverABI } from "../abi/SocialMultisigResolver";
import {
  classifySimulationFailure,
  ensureErc20Allowance,
  preflightEvmCall,
  simulateAndWriteContract,
} from "../components/tx";
import { en } from "../i18n/en";
import { decodeOpenBetError } from "../lib/errors";

const CORE = "0x00000000000000000000000000000000000000c0" as const;
const TOKEN = "0x00000000000000000000000000000000000000e2" as const;
const ACCOUNT = "0x00000000000000000000000000000000000000a1" as const;
const SIGNER = "0x00000000000000000000000000000000000000b2" as const;
const TX_HASH = `0x${"1".repeat(64)}` as Hex;

function simulateRevert(abi: Abi, data: Hex, functionName = "claim"): ContractFunctionExecutionError {
  return new ContractFunctionExecutionError(
    new ContractFunctionRevertedError({ abi, data, functionName }),
    { abi, functionName, args: [1n], contractAddress: CORE, sender: ACCOUNT },
  );
}

const INVALID_STATUS = encodeErrorResult({
  abi: OpenBetCoreABI,
  errorName: "InvalidStatus",
  args: [1, 4],
});
const NOT_A_WITNESS = encodeErrorResult({
  abi: SocialMultisigResolverABI,
  errorName: "NotAWitness",
  args: [SIGNER],
});
const INSUFFICIENT_ALLOWANCE = encodeErrorResult({
  abi: IERC20ErrorsABI,
  errorName: "ERC20InsufficientAllowance",
  args: [CORE, 0n, 10n],
});
const SAFE_ERC20_FAILED = encodeErrorResult({
  abi: OpenBetCoreABI,
  errorName: "SafeERC20FailedOperation",
  args: [TOKEN],
});
const REQUIRE_STRING = encodeErrorResult({
  abi: [{ type: "error", name: "Error", inputs: [{ name: "message", type: "string" }] }],
  errorName: "Error",
  args: ["nope"],
});

function mockClients(simulateError?: unknown) {
  const simulateContract = vi.fn(async () => {
    if (simulateError !== undefined) throw simulateError;
    return { request: {} };
  });
  const call = vi.fn(async () => {
    if (simulateError !== undefined) throw simulateError;
    return { data: "0x" };
  });
  const writeContract = vi.fn(async () => TX_HASH);
  const publicClient = { simulateContract, call } as unknown as PublicClient;
  const walletClient = {
    account: { address: ACCOUNT, type: "json-rpc" },
    chain: undefined,
    writeContract,
  } as unknown as WalletClient;
  return { publicClient, walletClient, simulateContract, call, writeContract };
}

const CLAIM_PARAMS = {
  account: ACCOUNT,
  chain: undefined,
  address: CORE,
  abi: OpenBetCoreABI,
  functionName: "claim",
  args: [1n, ACCOUNT],
} as const;

describe("classifySimulationFailure", () => {
  it("blocks decoded OpenBet and resolver custom errors", () => {
    expect(classifySimulationFailure(simulateRevert(OpenBetCoreABI, INVALID_STATUS))).toEqual({
      action: "block",
      errorName: "InvalidStatus",
    });
    // A resolver error bubbling through a Core call is not in the Core ABI, so
    // viem leaves it undecoded; the raw payload is decoded against all ABIs.
    expect(classifySimulationFailure(simulateRevert(OpenBetCoreABI, NOT_A_WITNESS))).toEqual({
      action: "block",
      errorName: "NotAWitness",
    });
  });

  it("proceeds on lag-prone ERC-20 errors right after approval or wrap", () => {
    expect(
      classifySimulationFailure(simulateRevert([...OpenBetCoreABI, ...IERC20ErrorsABI], INSUFFICIENT_ALLOWANCE)),
    ).toEqual({ action: "proceed" });
    expect(classifySimulationFailure(simulateRevert(OpenBetCoreABI, SAFE_ERC20_FAILED))).toEqual({
      action: "proceed",
    });
  });

  it("proceeds on Error(string), undecodable reverts and transport failures", () => {
    expect(classifySimulationFailure(simulateRevert(OpenBetCoreABI, REQUIRE_STRING))).toEqual({
      action: "proceed",
    });
    expect(classifySimulationFailure(simulateRevert(OpenBetCoreABI, "0xdeadbeef"))).toEqual({
      action: "proceed",
    });
    expect(
      classifySimulationFailure(new HttpRequestError({ url: "http://127.0.0.1:8545", status: 502 })),
    ).toEqual({ action: "proceed" });
    expect(classifySimulationFailure(new Error("fetch failed"))).toEqual({ action: "proceed" });
    expect(classifySimulationFailure(undefined)).toEqual({ action: "proceed" });
  });
});

describe("simulateAndWriteContract", () => {
  it("simulates the exact call and forwards the original params to the wallet", async () => {
    const { publicClient, walletClient, simulateContract, writeContract } = mockClients();
    const params = { ...CLAIM_PARAMS, value: 5n } as unknown as typeof CLAIM_PARAMS;
    await expect(simulateAndWriteContract(publicClient, walletClient, params)).resolves.toBe(TX_HASH);
    expect(simulateContract).toHaveBeenCalledWith({
      address: CORE,
      abi: OpenBetCoreABI,
      functionName: "claim",
      args: [1n, ACCOUNT],
      value: 5n,
      account: ACCOUNT,
    });
    expect(writeContract).toHaveBeenCalledTimes(1);
    expect(writeContract.mock.calls[0]?.[0 as never]).toBe(params);
  });

  it("falls back to the wallet account for simulation when params omit it", async () => {
    const { publicClient, walletClient, simulateContract } = mockClients();
    const { account: _account, ...withoutAccount } = CLAIM_PARAMS;
    await simulateAndWriteContract(publicClient, walletClient, withoutAccount as never);
    expect(simulateContract.mock.calls[0]?.[0 as never]).toMatchObject({
      account: { address: ACCOUNT },
    });
  });

  it("throws decodable contract rejections before the wallet opens", async () => {
    const { publicClient, walletClient, writeContract } = mockClients(
      simulateRevert(OpenBetCoreABI, INVALID_STATUS),
    );
    const failure = await simulateAndWriteContract(publicClient, walletClient, CLAIM_PARAMS).catch(
      (error: unknown) => error,
    );
    expect(writeContract).not.toHaveBeenCalled();
    expect(decodeOpenBetError(failure, "core", en)).toBe(
      en.errors.InvalidStatus.replace("{expected}", en.core.status.OPEN).replace(
        "{actual}",
        en.core.status.RESOLVED,
      ),
    );
  });

  it("still opens the wallet for lag-prone, transport and unknown failures", async () => {
    for (const error of [
      simulateRevert([...OpenBetCoreABI, ...IERC20ErrorsABI], INSUFFICIENT_ALLOWANCE),
      new HttpRequestError({ url: "http://127.0.0.1:8545" }),
      simulateRevert(OpenBetCoreABI, REQUIRE_STRING),
    ]) {
      const { publicClient, walletClient, writeContract } = mockClients(error);
      await expect(simulateAndWriteContract(publicClient, walletClient, CLAIM_PARAMS)).resolves.toBe(
        TX_HASH,
      );
      expect(writeContract).toHaveBeenCalledTimes(1);
    }
  });

  it("simulates both legs of the safe approval flow", async () => {
    const { publicClient, walletClient, simulateContract, writeContract } = mockClients();
    (publicClient as unknown as { waitForTransactionReceipt: unknown }).waitForTransactionReceipt =
      vi.fn(async () => ({ status: "success" }));
    await ensureErc20Allowance({
      walletClient,
      publicClient,
      token: TOKEN,
      spender: CORE,
      owner: ACCOUNT,
      currentAllowance: 1n,
      needed: 10n,
    });
    expect(simulateContract).toHaveBeenCalledTimes(2);
    expect(writeContract).toHaveBeenCalledTimes(2);
    expect(writeContract.mock.calls.map((args) => (args[0 as never] as { args: unknown[] }).args)).toEqual([
      [CORE, 0n],
      [CORE, 10n],
    ]);
    expect((simulateContract.mock.calls[0]?.[0 as never] as { abi: unknown }).abi).toBe(
      IERC20MetadataABI,
    );
  });
});

describe("preflightEvmCall", () => {
  const call = { account: ACCOUNT, to: CORE, data: "0x1234" as Hex, value: 3n };

  it("passes the raw call through eth_call", async () => {
    const { publicClient, call: callMock } = mockClients();
    await expect(preflightEvmCall(publicClient, call)).resolves.toBeUndefined();
    expect(callMock).toHaveBeenCalledWith(call);
  });

  it("throws decodable router/market rejections and tolerates the rest", async () => {
    const rejection = new CallExecutionError(new RawContractError({ data: INVALID_STATUS }), {
      account: { address: ACCOUNT, type: "json-rpc" },
      to: CORE,
      data: call.data,
    });
    await expect(preflightEvmCall(mockClients(rejection).publicClient, call)).rejects.toBe(rejection);

    const lag = new CallExecutionError(new RawContractError({ data: INSUFFICIENT_ALLOWANCE }), {
      account: { address: ACCOUNT, type: "json-rpc" },
    });
    await expect(preflightEvmCall(mockClients(lag).publicClient, call)).resolves.toBeUndefined();
    await expect(
      preflightEvmCall(mockClients(new Error("socket hang up")).publicClient, call),
    ).resolves.toBeUndefined();
  });
});
