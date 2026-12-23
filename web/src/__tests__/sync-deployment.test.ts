import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { getAddress } from "viem";
import { afterEach, describe, expect, it } from "vitest";

// @ts-ignore -- sync-deployment.mjs is plain ESM JavaScript without type declarations.
import {
  buildDeploymentEntry,
  buildDeploymentEnv,
  mergeDeploymentRegistry,
  parseBroadcastDeployment,
  readLockMetadata,
  stringifySortedJson,
  syncDeployment,
  syncDeploymentWithVerification,
  verifyDeploymentBytecode,
  withSyncLock,
// @ts-ignore -- declaration file is intentionally absent for this plain ESM script.
} from "../../scripts/sync-deployment.mjs";

const DEPLOYER = "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266";

const ADDRESSES = {
  core: "0x5fbdb2315678afecb367f032d93f642f64180aa3",
  pool: "0xe7f1725e7734ce288f8367e1bb143e90bb3f0512",
  socialMultisigResolver: "0x9fe46736679d2d9a65f0992f2272de9f3c7fa6e0",
  chainlinkPriceResolver: "0xcf7ed3acca5a467e9e704c703e8d87f634fb0fc9",
  usdc: "0xdc64a140aa3e981100a9beca4e685f962f0cf6c9",
  weth: "0x2279b7a0a67db372996a5fab50d91eaa73d2ebe6",
  ethUsdFeed: "0xa513e6e4b8f2a923d98304ec87f64353c4d5c853",
  optimisticBondResolver: "0x0dc913e7e2a0e4a3c0e1e2c1e7e0f3a9d1b2c3d4",
  weth9: "0x1111111111111111111111111111111111111111",
  order: "0x1234567890abcdef1234567890abcdef12345678",
  nativeRouter: "0xabcdef1234567890abcdef1234567890abcdef12",
};

const SCRIPT_PATH = fileURLToPath(new URL("../../scripts/sync-deployment.mjs", import.meta.url));

const tempDirs: string[] = [];

function makeTempRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openbet-sync-"));
  tempDirs.push(dir);
  return dir;
}

function makeHash(index: number): string {
  return `0x${index.toString(16).padStart(64, "0")}`;
}

interface FixtureOptions {
  includeChain?: boolean;
  includeMocks?: boolean;
  includeOptimistic?: boolean;
  includeWeth9?: boolean;
  includeOrder?: boolean;
  includeNativeRouter?: boolean;
}

function makeBroadcast(chainId: number, options: FixtureOptions = {}): Record<string, any> {
  const deployments: Array<{ contractName: string; contractAddress: string }> = [
    { contractName: "OpenBetCore", contractAddress: ADDRESSES.core },
    { contractName: "OpenBetPool", contractAddress: ADDRESSES.pool },
    { contractName: "SocialMultisigResolver", contractAddress: ADDRESSES.socialMultisigResolver },
    { contractName: "ChainlinkPriceResolver", contractAddress: ADDRESSES.chainlinkPriceResolver },
  ];
  if (options.includeMocks) {
    deployments.push(
      { contractName: "LocalDevERC20", contractAddress: ADDRESSES.usdc },
      { contractName: "LocalDevERC20", contractAddress: ADDRESSES.weth },
      { contractName: "LocalDevAggregatorV3", contractAddress: ADDRESSES.ethUsdFeed },
    );
  }
  if (options.includeOptimistic) {
    deployments.push({
      contractName: "OptimisticBondResolver",
      contractAddress: ADDRESSES.optimisticBondResolver,
    });
  }
  if (options.includeWeth9) {
    deployments.push({
      contractName: "LocalDevWETH9",
      contractAddress: ADDRESSES.weth9,
    });
  }
  if (options.includeOrder) {
    deployments.push({
      contractName: "OpenBetOrder",
      contractAddress: ADDRESSES.order,
    });
  }
  if (options.includeNativeRouter) {
    deployments.push({
      contractName: "OpenBetNativeRouter",
      contractAddress: ADDRESSES.nativeRouter,
    });
  }

  const transactions = deployments.map((deployment, index) => ({
    hash: makeHash(index + 1),
    transactionType: "CREATE",
    contractName: deployment.contractName,
    contractAddress: deployment.contractAddress,
    function: null,
    arguments: null,
    transaction: {
      from: DEPLOYER,
      to: null,
      gas: "0x200000",
      value: "0x0",
      input: "0x6080604052",
      nonce: `0x${index.toString(16)}`,
      chainId: `0x${chainId.toString(16)}`,
    },
  }));

  const receipts = transactions.map((transaction, index) => ({
    transactionHash: transaction.hash,
    transactionIndex: `0x${index.toString(16)}`,
    blockHash: makeHash(1000 + index),
    blockNumber: "0x1",
    from: DEPLOYER,
    to: null,
    cumulativeGasUsed: "0x200000",
    gasUsed: "0x200000",
    contractAddress: transaction.contractAddress,
    logs: [],
    status: "0x1",
    type: "0x2",
  }));

  const broadcast: Record<string, any> = {
    transactions,
    receipts,
    libraries: [],
    pending: [],
    returns: {},
  };
  if (options.includeChain !== false) {
    broadcast.chain = chainId;
  }
  return broadcast;
}

function writeBroadcastFile(
  repoRoot: string,
  script: string,
  chainId: number,
  broadcast: Record<string, any>,
): string {
  const dir = path.join(repoRoot, "broadcast", script, String(chainId));
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, "run-latest.json");
  fs.writeFileSync(filePath, JSON.stringify(broadcast, null, 2), "utf8");
  return filePath;
}

function runSyncCli(
  args: string[],
  cwd: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT_PATH, ...args], { cwd });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

function checksummedContracts() {
  return {
    core: getAddress(ADDRESSES.core),
    pool: getAddress(ADDRESSES.pool),
    socialMultisigResolver: getAddress(ADDRESSES.socialMultisigResolver),
    chainlinkPriceResolver: getAddress(ADDRESSES.chainlinkPriceResolver),
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("sync-deployment", () => {
  it("extracts a confirmed DeployOpenBet broadcast and writes canonical checksummed manifests", () => {
    const broadcast = makeBroadcast(8453);
    expect(parseBroadcastDeployment(broadcast)).toEqual({
      chainId: 8453,
      contracts: checksummedContracts(),
      mockTokens: {},
      mockPriceFeed: null,
    });

    const repoRoot = makeTempRepo();
    writeBroadcastFile(repoRoot, "DeployOpenBet.s.sol", 8453, broadcast);

    const result = syncDeployment({
      repoRoot,
      chainId: 8453,
      script: "DeployOpenBet.s.sol",
      updatedAt: "2026-01-02T03:04:05.000Z",
    });

    expect(result.entry).toEqual({
      chainId: 8453,
      contracts: checksummedContracts(),
      updatedAt: "2026-01-02T03:04:05.000Z",
    });
    expect(result.entry.samples).toBeUndefined();

    const canonical = JSON.parse(fs.readFileSync(result.canonicalPath, "utf8"));
    expect(canonical).toEqual(result.entry);
    expect(canonical.contracts.core).toBe(getAddress(ADDRESSES.core));
    expect(canonical.contracts.core).not.toBe(ADDRESSES.core);

    const registry = JSON.parse(fs.readFileSync(result.registryPath, "utf8"));
    expect(registry).toEqual({ "8453": result.entry });
  });

  it("extracts DeployLocalDev mock tokens/feed samples and accepts numeric receipt status 1", () => {
    const broadcast = makeBroadcast(31337, { includeMocks: true });
    for (const receipt of broadcast.receipts) {
      receipt.status = 1;
    }

    const parsed = parseBroadcastDeployment(broadcast);
    expect(parsed.chainId).toBe(31337);
    expect(parsed.contracts).toEqual(checksummedContracts());
    expect(parsed.mockTokens).toEqual({
      usdc: getAddress(ADDRESSES.usdc),
      weth: getAddress(ADDRESSES.weth),
    });
    expect(parsed.mockPriceFeed).toBe(getAddress(ADDRESSES.ethUsdFeed));

    const repoRoot = makeTempRepo();
    writeBroadcastFile(repoRoot, "DeployLocalDev.s.sol", 31337, broadcast);

    const result = syncDeployment({
      repoRoot,
      chainId: 31337,
      script: "DeployLocalDev.s.sol",
      updatedAt: "2026-01-02T03:04:05.000Z",
    });

    expect(result.entry.samples).toEqual({
      usdc: getAddress(ADDRESSES.usdc),
      weth: getAddress(ADDRESSES.weth),
      ethUsdFeed: getAddress(ADDRESSES.ethUsdFeed),
    });

    const canonical = JSON.parse(fs.readFileSync(result.canonicalPath, "utf8"));
    expect(canonical.samples).toEqual(result.entry.samples);
  });

  it("runs as a CLI with --chain and --script against a repo root", () => {
    const repoRoot = makeTempRepo();
    writeBroadcastFile(repoRoot, "DeployLocalDev.s.sol", 31337, makeBroadcast(31337, { includeMocks: true }));

    const stdout = execFileSync(
      process.execPath,
      [SCRIPT_PATH, "--repo-root", repoRoot, "--chain", "31337", "--script", "DeployLocalDev.s.sol"],
      { encoding: "utf8", cwd: repoRoot },
    );

    expect(stdout).toContain("Synced chain 31337");
    const canonicalPath = path.join(repoRoot, "deployments", "31337.json");
    const registryPath = path.join(repoRoot, "web", "src", "config", "deployments.json");
    expect(fs.existsSync(canonicalPath)).toBe(true);
    expect(fs.existsSync(registryPath)).toBe(true);

    const canonical = JSON.parse(fs.readFileSync(canonicalPath, "utf8"));
    expect(canonical.contracts).toEqual(checksummedContracts());
    expect(canonical.samples.usdc).toBe(getAddress(ADDRESSES.usdc));
  });

  it("refuses simulated broadcasts with missing or empty receipts and writes nothing", () => {
    const repoRoot = makeTempRepo();

    const missingReceipts = makeBroadcast(8453);
    delete missingReceipts.receipts;
    expect(() => parseBroadcastDeployment(missingReceipts)).toThrow(/receipts/i);

    const emptyReceipts = makeBroadcast(8453);
    emptyReceipts.receipts = [];
    expect(() => parseBroadcastDeployment(emptyReceipts)).toThrow(/receipts/i);

    const broadcastPath = writeBroadcastFile(repoRoot, "DeployOpenBet.s.sol", 8453, emptyReceipts);
    expect(() => syncDeployment({ repoRoot, chainId: 8453, script: "DeployOpenBet.s.sol" })).toThrow(/receipts/i);
    expect(fs.existsSync(path.join(repoRoot, "deployments", "8453.json"))).toBe(false);
    expect(fs.existsSync(broadcastPath)).toBe(true);
  });

  it("rejects unconfirmed receipts, missing receipts for required contracts, and non-create transactions", () => {
    const failedStatus = makeBroadcast(8453);
    failedStatus.receipts[0].status = "0x0";
    expect(() => parseBroadcastDeployment(failedStatus)).toThrow(/status|unconfirmed|refusing/i);

    const missingStatus = makeBroadcast(8453);
    delete missingStatus.receipts[1].status;
    expect(() => parseBroadcastDeployment(missingStatus)).toThrow(/status|unconfirmed|refusing/i);

    const missingReceipt = makeBroadcast(8453);
    missingReceipt.receipts = missingReceipt.receipts.filter(
      (receipt: Record<string, any>) => receipt.transactionHash !== missingReceipt.transactions[0].hash,
    );
    expect(() => parseBroadcastDeployment(missingReceipt)).toThrow(/missing matching receipt/i);

    const callInsteadOfCreate = makeBroadcast(8453);
    callInsteadOfCreate.transactions[0].transactionType = "CALL";
    expect(() => parseBroadcastDeployment(callInsteadOfCreate)).toThrow(/OpenBetCore/i);

    const repoRoot = makeTempRepo();
    const broadcastPath = writeBroadcastFile(repoRoot, "DeployOpenBet.s.sol", 8453, failedStatus);
    expect(() => syncDeployment({ repoRoot, broadcastPath, chainId: 8453 })).toThrow(/status|unconfirmed|refusing/i);
    expect(fs.existsSync(path.join(repoRoot, "deployments", "8453.json"))).toBe(false);
    expect(fs.existsSync(path.join(repoRoot, "web", "src", "config", "deployments.json"))).toBe(false);
  });

  it("rejects malformed and zero addresses without writing output files", () => {
    const malformedTx = makeBroadcast(8453);
    malformedTx.transactions[0].contractAddress = "0x1234";
    expect(() => parseBroadcastDeployment(malformedTx)).toThrow(/malformed|address/i);

    const nonHexTx = makeBroadcast(8453);
    nonHexTx.transactions[1].contractAddress = `0x${"zz".repeat(20)}`;
    expect(() => parseBroadcastDeployment(nonHexTx)).toThrow(/malformed|address/i);

    const badChecksumTx = makeBroadcast(8453);
    badChecksumTx.transactions[0].contractAddress = "0x5FbDB2315678afecb367f032d93F642f64180aa4";
    badChecksumTx.receipts[0].contractAddress = "0x5FbDB2315678afecb367f032d93F642f64180aa4";
    expect(() => parseBroadcastDeployment(badChecksumTx)).toThrow(/checksum/i);

    const malformedReceipt = makeBroadcast(8453);
    malformedReceipt.receipts[2].contractAddress = "0xnot-an-address";
    expect(() => parseBroadcastDeployment(malformedReceipt)).toThrow(/malformed|address/i);

    const zeroReceiptAddress = makeBroadcast(8453);
    zeroReceiptAddress.receipts[0].contractAddress = `0x${"00".repeat(20)}`;
    expect(() => parseBroadcastDeployment(zeroReceiptAddress)).toThrow(/zero address/i);

    const mismatchedAddress = makeBroadcast(8453);
    mismatchedAddress.receipts[0].contractAddress = ADDRESSES.pool;
    expect(() => parseBroadcastDeployment(mismatchedAddress)).toThrow(/mismatch/i);

    const repoRoot = makeTempRepo();
    const broadcastPath = writeBroadcastFile(repoRoot, "DeployOpenBet.s.sol", 8453, malformedTx);
    expect(() => syncDeployment({ repoRoot, broadcastPath, chainId: 8453 })).toThrow(/malformed|address/i);
    expect(fs.existsSync(path.join(repoRoot, "deployments", "8453.json"))).toBe(false);
  });

  it("rejects symlinked broadcast inputs and symlinked output paths", () => {
    const repoRoot = makeTempRepo();
    const realBroadcastPath = writeBroadcastFile(repoRoot, "DeployOpenBet.s.sol", 8453, makeBroadcast(8453));
    const symlinkInput = path.join(repoRoot, "linked-broadcast.json");
    fs.symlinkSync(realBroadcastPath, symlinkInput);

    expect(() => syncDeployment({ repoRoot, broadcastPath: symlinkInput, chainId: 8453 })).toThrow(/symbolic link/i);

    const outsidePath = path.join(repoRoot, "outside.json");
    fs.writeFileSync(outsidePath, '{"untouched":true}\n', "utf8");

    const deploymentsDir = path.join(repoRoot, "deployments");
    fs.mkdirSync(deploymentsDir, { recursive: true });
    const symlinkCanonical = path.join(deploymentsDir, "8453.json");
    fs.symlinkSync(outsidePath, symlinkCanonical);
    expect(() => syncDeployment({ repoRoot, broadcastPath: realBroadcastPath, chainId: 8453 })).toThrow(
      /symbolic link/i,
    );
    expect(fs.readFileSync(outsidePath, "utf8")).toBe('{"untouched":true}\n');

    fs.rmSync(symlinkCanonical);

    const configDir = path.join(repoRoot, "web", "src", "config");
    fs.mkdirSync(configDir, { recursive: true });
    const symlinkRegistry = path.join(configDir, "deployments.json");
    fs.symlinkSync(outsidePath, symlinkRegistry);
    expect(() => syncDeployment({ repoRoot, broadcastPath: realBroadcastPath, chainId: 8453 })).toThrow(
      /symbolic link/i,
    );
    expect(fs.readFileSync(outsidePath, "utf8")).toBe('{"untouched":true}\n');
    expect(fs.existsSync(path.join(deploymentsDir, "8453.json"))).toBe(false);
  });

  it("merges multiple chains without dropping existing entries and is idempotent", () => {
    const repoRoot = makeTempRepo();
    const registryPath = path.join(repoRoot, "web", "src", "config", "deployments.json");
    fs.mkdirSync(path.dirname(registryPath), { recursive: true });

    const existingChain10 = {
      chainId: 10,
      contracts: checksummedContracts(),
      updatedAt: "2025-12-31T00:00:00.000Z",
    };
    fs.writeFileSync(registryPath, `${JSON.stringify({ "10": existingChain10 }, null, 2)}\n`, "utf8");

    writeBroadcastFile(repoRoot, "DeployOpenBet.s.sol", 8453, makeBroadcast(8453));
    writeBroadcastFile(repoRoot, "DeployOpenBet.s.sol", 42161, makeBroadcast(42161));

    const baseRun = syncDeployment({
      repoRoot,
      chainId: 8453,
      script: "DeployOpenBet.s.sol",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    const arbitrumRun = syncDeployment({
      repoRoot,
      chainId: 42161,
      script: "DeployOpenBet.s.sol",
      updatedAt: "2026-01-02T00:00:00.000Z",
    });

    let registry = JSON.parse(fs.readFileSync(registryPath, "utf8"));
    expect(Object.keys(registry).sort()).toEqual(["10", "42161", "8453"]);
    expect(registry["10"]).toEqual(existingChain10);
    expect(registry["8453"]).toEqual(baseRun.entry);
    expect(registry["42161"]).toEqual(arbitrumRun.entry);
    expect(fs.existsSync(path.join(repoRoot, "deployments", "8453.json"))).toBe(true);
    expect(fs.existsSync(path.join(repoRoot, "deployments", "42161.json"))).toBe(true);

    // Re-syncing 8453 updates only its own entry and preserves 42161 and legacy entries.
    syncDeployment({
      repoRoot,
      chainId: 8453,
      script: "DeployOpenBet.s.sol",
      updatedAt: "2026-01-03T00:00:00.000Z",
    });

    registry = JSON.parse(fs.readFileSync(registryPath, "utf8"));
    expect(Object.keys(registry).sort()).toEqual(["10", "42161", "8453"]);
    expect(registry["10"]).toEqual(existingChain10);
    expect(registry["42161"]).toEqual(arbitrumRun.entry);
    expect(registry["8453"].updatedAt).toBe("2026-01-03T00:00:00.000Z");

    const merged = mergeDeploymentRegistry({ "10": existingChain10 }, 8453, baseRun.entry);
    expect(merged["10"]).toEqual(existingChain10);
    expect(merged["8453"]).toEqual(baseRun.entry);
    expect(() => mergeDeploymentRegistry([], 8453, baseRun.entry)).toThrow(/JSON object/i);
  });

  it("rejects symlinked ancestor directories for broadcast inputs and registry outputs", () => {
    const repoRoot = makeTempRepo();
    const outsideRoot = makeTempRepo();
    const outsideBroadcastDir = path.join(outsideRoot, "broadcast");
    const outsideRunDir = path.join(outsideBroadcastDir, "DeployOpenBet.s.sol", "8453");
    fs.mkdirSync(outsideRunDir, { recursive: true });
    fs.writeFileSync(
      path.join(outsideRunDir, "run-latest.json"),
      JSON.stringify(makeBroadcast(8453), null, 2),
      "utf8",
    );
    fs.symlinkSync(outsideBroadcastDir, path.join(repoRoot, "broadcast"));

    expect(() =>
      syncDeployment({ repoRoot, chainId: 8453, script: "DeployOpenBet.s.sol" }),
    ).toThrow(/symbolic link/i);
    expect(fs.existsSync(path.join(repoRoot, "deployments", "8453.json"))).toBe(false);

    const repoRoot2 = makeTempRepo();
    const outsideWebDir = path.join(makeTempRepo(), "web");
    fs.mkdirSync(path.join(outsideWebDir, "src", "config"), { recursive: true });
    writeBroadcastFile(repoRoot2, "DeployOpenBet.s.sol", 8453, makeBroadcast(8453));
    fs.symlinkSync(outsideWebDir, path.join(repoRoot2, "web"));

    expect(() =>
      syncDeployment({ repoRoot: repoRoot2, chainId: 8453, script: "DeployOpenBet.s.sol" }),
    ).toThrow(/symbolic link/i);
    expect(fs.existsSync(path.join(outsideWebDir, "src", "config", "deployments.json"))).toBe(false);
    expect(fs.existsSync(path.join(repoRoot2, "deployments", "8453.json"))).toBe(false);
  });

  it.skipIf(typeof process.getuid === "function" && process.getuid() === 0)(
    "rolls back canonical output when staging the registry fails",
    () => {
      const repoRoot = makeTempRepo();
      writeBroadcastFile(repoRoot, "DeployOpenBet.s.sol", 8453, makeBroadcast(8453));
      const configDir = path.join(repoRoot, "web", "src", "config");
      fs.mkdirSync(configDir, { recursive: true });
      fs.chmodSync(configDir, 0o555);

      try {
        expect(() =>
          syncDeployment({ repoRoot, chainId: 8453, script: "DeployOpenBet.s.sol" }),
        ).toThrow();
        expect(fs.existsSync(path.join(repoRoot, "deployments", "8453.json"))).toBe(false);
        expect(fs.existsSync(path.join(repoRoot, "deployments", ".sync-deployment.lock"))).toBe(false);
        expect(fs.readdirSync(path.join(repoRoot, "deployments"))).toEqual([]);
      } finally {
        fs.chmodSync(configDir, 0o755);
      }

      const priorRepoRoot = makeTempRepo();
      writeBroadcastFile(priorRepoRoot, "DeployOpenBet.s.sol", 8453, makeBroadcast(8453));
      const priorDeploymentsDir = path.join(priorRepoRoot, "deployments");
      fs.mkdirSync(priorDeploymentsDir, { recursive: true });
      const priorCanonicalPath = path.join(priorDeploymentsDir, "8453.json");
      const priorContent = '{"chainId":8453,"marker":"prior"}\n';
      fs.writeFileSync(priorCanonicalPath, priorContent, "utf8");
      const priorConfigDir = path.join(priorRepoRoot, "web", "src", "config");
      fs.mkdirSync(priorConfigDir, { recursive: true });
      fs.chmodSync(priorConfigDir, 0o555);

      try {
        expect(() =>
          syncDeployment({ repoRoot: priorRepoRoot, chainId: 8453, script: "DeployOpenBet.s.sol" }),
        ).toThrow();
        expect(fs.readFileSync(priorCanonicalPath, "utf8")).toBe(priorContent);
        expect(fs.existsSync(path.join(priorConfigDir, "deployments.json"))).toBe(false);
        expect(fs.existsSync(path.join(priorDeploymentsDir, ".sync-deployment.lock"))).toBe(false);
      } finally {
        fs.chmodSync(priorConfigDir, 0o755);
      }
    },
  );

  it("serializes concurrent multi-chain syncs and releases the lock", async () => {
    const repoRoot = makeTempRepo();
    writeBroadcastFile(repoRoot, "DeployOpenBet.s.sol", 8453, makeBroadcast(8453));
    writeBroadcastFile(repoRoot, "DeployOpenBet.s.sol", 10, makeBroadcast(10));

    const [baseRun, opRun] = await Promise.all([
      runSyncCli(["--repo-root", repoRoot, "--chain", "8453", "--script", "DeployOpenBet.s.sol"], repoRoot),
      runSyncCli(["--repo-root", repoRoot, "--chain", "10", "--script", "DeployOpenBet.s.sol"], repoRoot),
    ]);
    expect(baseRun.code, baseRun.stderr).toBe(0);
    expect(opRun.code, opRun.stderr).toBe(0);

    const registryPath = path.join(repoRoot, "web", "src", "config", "deployments.json");
    const registry = JSON.parse(fs.readFileSync(registryPath, "utf8"));
    expect(Object.keys(registry).sort()).toEqual(["10", "8453"]);
    expect(registry["8453"].contracts).toEqual(checksummedContracts());
    expect(registry["10"].contracts).toEqual(checksummedContracts());
    expect(fs.existsSync(path.join(repoRoot, "deployments", "8453.json"))).toBe(true);
    expect(fs.existsSync(path.join(repoRoot, "deployments", "10.json"))).toBe(true);
    expect(fs.existsSync(path.join(repoRoot, "deployments", ".sync-deployment.lock"))).toBe(false);
  });

  it("recovers from a stale lock left by a dead process", () => {
    const repoRoot = makeTempRepo();
    writeBroadcastFile(repoRoot, "DeployOpenBet.s.sol", 8453, makeBroadcast(8453));
    const deploymentsDir = path.join(repoRoot, "deployments");
    fs.mkdirSync(deploymentsDir, { recursive: true });
    const lockPath = path.join(deploymentsDir, ".sync-deployment.lock");
    fs.writeFileSync(
      lockPath,
      `${JSON.stringify({ pid: 999999, createdAt: Date.now() - 60_000 })}\n`,
      "utf8",
    );

    const result = syncDeployment({ repoRoot, chainId: 8453, script: "DeployOpenBet.s.sol" });
    expect(result.chainId).toBe(8453);
    expect(fs.existsSync(lockPath)).toBe(false);
    expect(fs.existsSync(`${lockPath}.reclaim`)).toBe(false);
    const registry = JSON.parse(fs.readFileSync(result.registryPath, "utf8"));
    expect(registry["8453"]).toEqual(result.entry);
  });

  it("refuses to delete a successor lock whose token/inode belongs to another owner", () => {
    const dir = makeTempRepo();
    const lockPath = path.join(dir, ".sync-deployment.lock");
    const foreign = { pid: process.pid, token: "successor-token", createdAt: Date.now() };
    let successorIno: number | null = null;

    withSyncLock(lockPath, "Sync lock", () => {
      // Simulate our lock being reclaimed after staleness and replaced by a
      // successor's fresh lock (new inode + new token).
      const successorTmp = path.join(dir, ".successor.lock.tmp");
      fs.writeFileSync(successorTmp, `${JSON.stringify(foreign)}\n`, {
        encoding: "utf8",
        flag: "wx",
        mode: 0o600,
      });
      fs.renameSync(successorTmp, lockPath);
      successorIno = fs.lstatSync(lockPath).ino;
    });

    expect(fs.existsSync(lockPath)).toBe(true);
    expect(fs.readFileSync(lockPath, "utf8")).toBe(`${JSON.stringify(foreign)}\n`);
    expect(readLockMetadata(lockPath)).toEqual(foreign);
    expect(fs.lstatSync(lockPath).ino).toBe(successorIno);
  });

  it("serializes concurrent stale-lock reclamation without lost registry updates", async () => {
    const repoRoot = makeTempRepo();
    writeBroadcastFile(repoRoot, "DeployOpenBet.s.sol", 8453, makeBroadcast(8453));
    writeBroadcastFile(repoRoot, "DeployOpenBet.s.sol", 10, makeBroadcast(10));
    const deploymentsDir = path.join(repoRoot, "deployments");
    fs.mkdirSync(deploymentsDir, { recursive: true });
    const lockPath = path.join(deploymentsDir, ".sync-deployment.lock");
    const staleTime = new Date(Date.now() - 60_000);
    fs.writeFileSync(
      lockPath,
      `${JSON.stringify({ pid: 999999, createdAt: staleTime.getTime() })}\n`,
      "utf8",
    );
    fs.utimesSync(lockPath, staleTime, staleTime);

    const [baseRun, opRun] = await Promise.all([
      runSyncCli(["--repo-root", repoRoot, "--chain", "8453", "--script", "DeployOpenBet.s.sol"], repoRoot),
      runSyncCli(["--repo-root", repoRoot, "--chain", "10", "--script", "DeployOpenBet.s.sol"], repoRoot),
    ]);
    expect(baseRun.code, baseRun.stderr).toBe(0);
    expect(opRun.code, opRun.stderr).toBe(0);

    const registryPath = path.join(repoRoot, "web", "src", "config", "deployments.json");
    const registry = JSON.parse(fs.readFileSync(registryPath, "utf8"));
    expect(Object.keys(registry).sort()).toEqual(["10", "8453"]);
    expect(registry["8453"].contracts).toEqual(checksummedContracts());
    expect(registry["10"].contracts).toEqual(checksummedContracts());
    expect(fs.existsSync(lockPath)).toBe(false);
    expect(fs.existsSync(`${lockPath}.reclaim`)).toBe(false);
  });

  it("ignores zero-padded and chain-mismatched canonical manifest files", () => {
    const repoRoot = makeTempRepo();
    const deploymentsDir = path.join(repoRoot, "deployments");
    const registryPath = path.join(repoRoot, "web", "src", "config", "deployments.json");
    fs.mkdirSync(deploymentsDir, { recursive: true });
    fs.mkdirSync(path.dirname(registryPath), { recursive: true });

    const chain1Entry = buildDeploymentEntry({
      chainId: 1,
      contracts: checksummedContracts(),
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    const strayZeroPadded = {
      ...buildDeploymentEntry({
        chainId: 1,
        contracts: checksummedContracts(),
        updatedAt: "2026-01-02T00:00:00.000Z",
      }),
      legacyMarker: "stray-zero-padded",
    };
    const mismatchedChainFile = {
      ...buildDeploymentEntry({
        chainId: 1,
        contracts: checksummedContracts(),
        updatedAt: "2026-01-03T00:00:00.000Z",
      }),
      legacyMarker: "mismatched-chain",
    };
    fs.writeFileSync(path.join(deploymentsDir, "1.json"), stringifySortedJson(chain1Entry), "utf8");
    fs.writeFileSync(path.join(deploymentsDir, "01.json"), stringifySortedJson(strayZeroPadded), "utf8");
    fs.writeFileSync(
      path.join(deploymentsDir, "0.json"),
      stringifySortedJson({ ...strayZeroPadded, chainId: 0 }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(deploymentsDir, "2.json"),
      stringifySortedJson(mismatchedChainFile),
      "utf8",
    );
    fs.writeFileSync(registryPath, stringifySortedJson({ "1": chain1Entry }), "utf8");
    writeBroadcastFile(repoRoot, "DeployOpenBet.s.sol", 10, makeBroadcast(10));

    const result = syncDeployment({
      repoRoot,
      chainId: 10,
      script: "DeployOpenBet.s.sol",
      updatedAt: "2026-01-04T00:00:00.000Z",
    });

    const registry = JSON.parse(fs.readFileSync(registryPath, "utf8"));
    expect(registry["1"]).toEqual(chain1Entry);
    expect(registry["1"].legacyMarker).toBeUndefined();
    expect(registry["0"]).toBeUndefined();
    expect(registry["2"]).toBeUndefined();
    expect(registry["10"]).toEqual(result.entry);
  });

  it("recovers from 0-byte, corrupt, self-owned stale, and fresh dead-PID locks", () => {
    const scenarios: Array<{ name: string; write: (lockPath: string) => void }> = [
      {
        name: "0-byte stale lock",
        write: (lockPath) => {
          const old = new Date(Date.now() - 60_000);
          fs.writeFileSync(lockPath, "", "utf8");
          fs.utimesSync(lockPath, old, old);
        },
      },
      {
        name: "corrupt JSON stale lock",
        write: (lockPath) => {
          const old = new Date(Date.now() - 60_000);
          fs.writeFileSync(lockPath, "{not-json", "utf8");
          fs.utimesSync(lockPath, old, old);
        },
      },
      {
        name: "stale self-PID lock",
        write: (lockPath) => {
          const old = new Date(Date.now() - 60_000);
          fs.writeFileSync(
            lockPath,
            `${JSON.stringify({ pid: process.pid, createdAt: old.getTime() })}\n`,
            "utf8",
          );
          fs.utimesSync(lockPath, old, old);
        },
      },
      {
        name: "fresh dead-PID lock",
        write: (lockPath) => {
          fs.writeFileSync(
            lockPath,
            `${JSON.stringify({ pid: 999999, createdAt: Date.now() })}\n`,
            "utf8",
          );
        },
      },
    ];

    for (const scenario of scenarios) {
      const repoRoot = makeTempRepo();
      writeBroadcastFile(repoRoot, "DeployOpenBet.s.sol", 8453, makeBroadcast(8453));
      const deploymentsDir = path.join(repoRoot, "deployments");
      fs.mkdirSync(deploymentsDir, { recursive: true });
      const lockPath = path.join(deploymentsDir, ".sync-deployment.lock");
      scenario.write(lockPath);

      const startedAt = Date.now();
      const result = syncDeployment({
        repoRoot,
        chainId: 8453,
        script: "DeployOpenBet.s.sol",
        updatedAt: "2026-02-01T00:00:00.000Z",
      });
      expect(Date.now() - startedAt, scenario.name).toBeLessThan(2000);
      expect(result.chainId, scenario.name).toBe(8453);
      expect(fs.existsSync(lockPath), scenario.name).toBe(false);
      const registry = JSON.parse(fs.readFileSync(result.registryPath, "utf8"));
      expect(registry["8453"], scenario.name).toEqual(result.entry);
    }
  });

  it("rejects an in-repo ..evil directory symlinked outside the repo root", () => {
    const repoRoot = makeTempRepo();
    const outsideDir = makeTempRepo();
    writeBroadcastFile(repoRoot, "DeployOpenBet.s.sol", 8453, makeBroadcast(8453));
    fs.symlinkSync(outsideDir, path.join(repoRoot, "..evil"));

    expect(() =>
      syncDeployment({
        repoRoot,
        chainId: 8453,
        script: "DeployOpenBet.s.sol",
        deploymentsDir: "..evil/a/b/c",
      }),
    ).toThrow(/symbolic link/i);
    expect(fs.existsSync(path.join(outsideDir, "a", "b", "c", "8453.json"))).toBe(false);
  });

  it("reconciles canonical manifests ahead of the registry after a crash between renames", () => {
    const repoRoot = makeTempRepo();
    const deploymentsDir = path.join(repoRoot, "deployments");
    const registryPath = path.join(repoRoot, "web", "src", "config", "deployments.json");
    fs.mkdirSync(deploymentsDir, { recursive: true });
    fs.mkdirSync(path.dirname(registryPath), { recursive: true });

    const entryV1 = buildDeploymentEntry({
      chainId: 1,
      contracts: checksummedContracts(),
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    const entryV2 = buildDeploymentEntry({
      chainId: 1,
      contracts: checksummedContracts(),
      updatedAt: "2026-01-02T00:00:00.000Z",
    });
    const canonicalV2 = { ...entryV2, legacyMarker: "preserved" };
    fs.writeFileSync(path.join(deploymentsDir, "1.json"), stringifySortedJson(canonicalV2), "utf8");
    fs.writeFileSync(registryPath, stringifySortedJson({ "1": entryV1 }), "utf8");
    writeBroadcastFile(repoRoot, "DeployOpenBet.s.sol", 10, makeBroadcast(10));

    const result = syncDeployment({
      repoRoot,
      chainId: 10,
      script: "DeployOpenBet.s.sol",
      updatedAt: "2026-01-03T00:00:00.000Z",
    });

    const registry = JSON.parse(fs.readFileSync(registryPath, "utf8"));
    expect(registry["1"]).toEqual(canonicalV2);
    expect(registry["1"].updatedAt).toBe("2026-01-02T00:00:00.000Z");
    expect(registry["1"].legacyMarker).toBe("preserved");
    expect(registry["10"]).toEqual(result.entry);
    expect(registry["10"].updatedAt).toBe("2026-01-03T00:00:00.000Z");
  });

  it("rejects CREATE transactions without hash or contractAddress instead of matching by receipt order", () => {
    const broadcast = makeBroadcast(8453);
    for (const tx of broadcast.transactions) {
      delete tx.hash;
      delete tx.contractAddress;
    }
    broadcast.receipts = [...broadcast.receipts].reverse();
    expect(() => parseBroadcastDeployment(broadcast)).toThrow(
      /missing both transaction hash and contractAddress/i,
    );

    const addressOnly = makeBroadcast(8453);
    for (const tx of addressOnly.transactions) {
      delete tx.hash;
    }
    addressOnly.receipts = [...addressOnly.receipts].reverse();
    expect(parseBroadcastDeployment(addressOnly).contracts).toEqual(checksummedContracts());
  });

  it("builds deterministic sorted JSON and validates broadcast chain consistency", () => {
    expect(stringifySortedJson({ b: 1, a: { d: 2, c: 3 } })).toBe(
      '{\n  "a": {\n    "c": 3,\n    "d": 2\n  },\n  "b": 1\n}\n',
    );

    const entry = buildDeploymentEntry({
      chainId: 10,
      contracts: checksummedContracts(),
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    expect(entry).toEqual({
      chainId: 10,
      contracts: checksummedContracts(),
      updatedAt: "2026-01-01T00:00:00.000Z",
    });

    const broadcast = makeBroadcast(8453);
    expect(() => parseBroadcastDeployment(broadcast, { chainId: 42161 })).toThrow(/chain id mismatch/i);

    const withoutChain = makeBroadcast(8453, { includeChain: false });
    expect(parseBroadcastDeployment(withoutChain).chainId).toBeNull();
    expect(parseBroadcastDeployment(withoutChain, { chainId: 8453 }).chainId).toBe(8453);
  });

  it("extracts the optional v1.1 OptimisticBondResolver and LocalDevWETH9 sample", () => {
    const broadcast = makeBroadcast(31337, {
      includeMocks: true,
      includeOptimistic: true,
      includeWeth9: true,
    });
    const parsed = parseBroadcastDeployment(broadcast);
    expect(parsed.contracts).toEqual({
      ...checksummedContracts(),
      optimisticBondResolver: getAddress(ADDRESSES.optimisticBondResolver),
    });
    expect(parsed.mockTokens).toEqual({
      usdc: getAddress(ADDRESSES.usdc),
      weth: getAddress(ADDRESSES.weth),
      weth9: getAddress(ADDRESSES.weth9),
    });
    expect(parsed.mockPriceFeed).toBe(getAddress(ADDRESSES.ethUsdFeed));

    const repoRoot = makeTempRepo();
    writeBroadcastFile(
      repoRoot,
      "DeployLocalDev.s.sol",
      31337,
      broadcast,
    );
    const result = syncDeployment({
      repoRoot,
      chainId: 31337,
      script: "DeployLocalDev.s.sol",
      updatedAt: "2026-02-02T00:00:00.000Z",
    });
    expect(result.entry.contracts.optimisticBondResolver).toBe(
      getAddress(ADDRESSES.optimisticBondResolver),
    );
    expect(result.entry.samples).toEqual({
      usdc: getAddress(ADDRESSES.usdc),
      weth: getAddress(ADDRESSES.weth),
      weth9: getAddress(ADDRESSES.weth9),
      ethUsdFeed: getAddress(ADDRESSES.ethUsdFeed),
    });

    const canonical = JSON.parse(fs.readFileSync(result.canonicalPath, "utf8"));
    expect(canonical.contracts.optimisticBondResolver).toBe(
      getAddress(ADDRESSES.optimisticBondResolver),
    );
    expect(canonical.samples.weth9).toBe(getAddress(ADDRESSES.weth9));
    const registry = JSON.parse(fs.readFileSync(result.registryPath, "utf8"));
    expect(registry["31337"].contracts.optimisticBondResolver).toBe(
      getAddress(ADDRESSES.optimisticBondResolver),
    );
    expect(registry["31337"].samples.weth9).toBe(getAddress(ADDRESSES.weth9));

    // Registry reconciliation preserves the optional fields when syncing another chain.
    writeBroadcastFile(repoRoot, "DeployOpenBet.s.sol", 8453, makeBroadcast(8453));
    syncDeployment({
      repoRoot,
      chainId: 8453,
      script: "DeployOpenBet.s.sol",
      updatedAt: "2026-02-03T00:00:00.000Z",
    });
    const reconciled = JSON.parse(fs.readFileSync(result.registryPath, "utf8"));
    expect(reconciled["31337"].contracts.optimisticBondResolver).toBe(
      getAddress(ADDRESSES.optimisticBondResolver),
    );
    expect(reconciled["31337"].samples.weth9).toBe(getAddress(ADDRESSES.weth9));
  });

  it("rejects malformed or unconfirmed optional OptimisticBondResolver and LocalDevWETH9 receipts", () => {
    const failedOptimistic = makeBroadcast(8453, { includeOptimistic: true });
    const optimisticTx = failedOptimistic.transactions.find(
      (tx: Record<string, any>) => tx.contractName === "OptimisticBondResolver",
    );
    const optimisticReceipt = failedOptimistic.receipts.find(
      (receipt: Record<string, any>) => receipt.transactionHash === optimisticTx.hash,
    );
    optimisticReceipt.status = "0x0";
    expect(() => parseBroadcastDeployment(failedOptimistic)).toThrow(/status|unconfirmed|refusing/i);

    const missingOptimisticReceipt = makeBroadcast(8453, { includeOptimistic: true });
    const missingTx = missingOptimisticReceipt.transactions.find(
      (tx: Record<string, any>) => tx.contractName === "OptimisticBondResolver",
    );
    missingOptimisticReceipt.receipts = missingOptimisticReceipt.receipts.filter(
      (receipt: Record<string, any>) => receipt.transactionHash !== missingTx.hash,
    );
    expect(() => parseBroadcastDeployment(missingOptimisticReceipt)).toThrow(/missing matching receipt/i);

    const badWeth9 = makeBroadcast(31337, { includeWeth9: true });
    const weth9Tx = badWeth9.transactions.find(
      (tx: Record<string, any>) => tx.contractName === "LocalDevWETH9",
    );
    const weth9Receipt = badWeth9.receipts.find(
      (receipt: Record<string, any>) => receipt.transactionHash === weth9Tx.hash,
    );
    weth9Receipt.contractAddress = "0x1234";
    expect(() => parseBroadcastDeployment(badWeth9)).toThrow(/malformed|address/i);

    const repoRoot = makeTempRepo();
    writeBroadcastFile(repoRoot, "DeployOpenBet.s.sol", 8453, failedOptimistic);
    expect(() => syncDeployment({ repoRoot, chainId: 8453, script: "DeployOpenBet.s.sol" })).toThrow(
      /status|unconfirmed|refusing/i,
    );
    expect(fs.existsSync(path.join(repoRoot, "deployments", "8453.json"))).toBe(false);
  });

  it("keeps v1.0 broadcasts without optional contracts backward compatible", () => {
    const parsed = parseBroadcastDeployment(makeBroadcast(8453));
    expect("optimisticBondResolver" in parsed.contracts).toBe(false);
    expect("weth9" in parsed.mockTokens).toBe(false);

    const entry = buildDeploymentEntry({
      chainId: 8453,
      contracts: checksummedContracts(),
      updatedAt: "2026-02-01T00:00:00.000Z",
    });
    expect("optimisticBondResolver" in entry.contracts).toBe(false);
    expect(entry.samples).toBeUndefined();
  });

  it("supports optional startBlock and preserves it across canonical manifest reconciliation", () => {
    const repoRoot = makeTempRepo();
    writeBroadcastFile(repoRoot, "DeployOpenBet.s.sol", 8453, makeBroadcast(8453));
    writeBroadcastFile(repoRoot, "DeployOpenBet.s.sol", 10, makeBroadcast(10));

    const baseRes = syncDeployment({
      repoRoot,
      chainId: 8453,
      script: "DeployOpenBet.s.sol",
      startBlock: "0x100",
      updatedAt: "2026-03-01T00:00:00.000Z",
    });
    expect(baseRes.entry.startBlock).toBe(256);

    const opRes = syncDeployment({
      repoRoot,
      chainId: 10,
      script: "DeployOpenBet.s.sol",
      updatedAt: "2026-03-02T00:00:00.000Z",
    });
    expect(opRes.entry.startBlock).toBeUndefined();
    expect(opRes.registry["8453"].startBlock).toBe(256);

    // Re-syncing chain 8453 for the same pool without --start-block preserves startBlock=256.
    const resyncedBase = syncDeployment({
      repoRoot,
      chainId: 8453,
      script: "DeployOpenBet.s.sol",
      updatedAt: "2026-03-03T00:00:00.000Z",
    });
    expect(resyncedBase.entry.startBlock).toBe(256);
    expect(resyncedBase.registry["8453"].startBlock).toBe(256);
  });

  it("never steals an aged lockfile held by another live local process", async () => {
    const liveOtherPid = process.ppid > 1 && process.ppid !== process.pid ? process.ppid : null;
    if (liveOtherPid === null) return;
    const repoRoot = makeTempRepo();
    writeBroadcastFile(repoRoot, "DeployOpenBet.s.sol", 8453, makeBroadcast(8453));
    const deploymentsDir = path.join(repoRoot, "deployments");
    fs.mkdirSync(deploymentsDir, { recursive: true });
    const lockPath = path.join(deploymentsDir, ".sync-deployment.lock");
    const staleTime = new Date(Date.now() - 60_000);
    const liveLock = `${JSON.stringify({
      pid: liveOtherPid,
      token: "live-owner-token",
      createdAt: staleTime.getTime(),
    })}\n`;
    fs.writeFileSync(lockPath, liveLock, "utf8");
    fs.utimesSync(lockPath, staleTime, staleTime);

    const run = await runSyncCli(
      ["--repo-root", repoRoot, "--chain", "8453", "--script", "DeployOpenBet.s.sol"],
      repoRoot,
    );
    expect(run.code).not.toBe(0);
    expect(run.stderr).toMatch(/timed out/i);
    expect(fs.readFileSync(lockPath, "utf8")).toBe(liveLock);
  }, 15_000);

  it("syncs v1.2 OpenBetOrder and OpenBetNativeRouter with env output and live eth_getCode verification", async () => {
    const rpcRequests: string[] = [];
    let failAddress: string | null = null;
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        const request = JSON.parse(body);
        const address = String(request.params?.[0] ?? "");
        rpcRequests.push(address);
        const result =
          failAddress !== null && address.toLowerCase() === failAddress.toLowerCase()
            ? "0x"
            : "0x60006000808080";
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const rpcUrl = `http://127.0.0.1:${(server.address() as any).port}`;
    try {
      const repoRoot = makeTempRepo();
      writeBroadcastFile(
        repoRoot,
        "DeployLocalDev.s.sol",
        31337,
        makeBroadcast(31337, {
          includeMocks: true,
          includeOptimistic: true,
          includeOrder: true,
          includeNativeRouter: true,
        }),
      );
      const run = await runSyncCli(
        [
          "--repo-root",
          repoRoot,
          "--chain",
          "31337",
          "--script",
          "DeployLocalDev.s.sol",
          "--env-out",
          ".env.local",
          "--rpc-url",
          rpcUrl,
        ],
        repoRoot,
      );
      expect(run.code, run.stderr).toBe(0);
      expect(rpcRequests).toContain(getAddress(ADDRESSES.core));
      expect(rpcRequests).toContain(getAddress(ADDRESSES.order));
      expect(rpcRequests).toContain(getAddress(ADDRESSES.nativeRouter));

      const canonical = JSON.parse(
        fs.readFileSync(path.join(repoRoot, "deployments", "31337.json"), "utf8"),
      );
      expect(canonical.contracts.order).toBe(getAddress(ADDRESSES.order));
      expect(canonical.contracts.nativeRouter).toBe(getAddress(ADDRESSES.nativeRouter));
      expect(canonical.contracts.optimisticBondResolver).toBe(
        getAddress(ADDRESSES.optimisticBondResolver),
      );
      const envText = fs.readFileSync(path.join(repoRoot, ".env.local"), "utf8");
      expect(envText).toContain(`NEXT_PUBLIC_OPENBET_ORDER_ADDRESS=${getAddress(ADDRESSES.order)}`);
      expect(envText).toContain(
        `NEXT_PUBLIC_OPENBET_NATIVE_ROUTER_ADDRESS=${getAddress(ADDRESSES.nativeRouter)}`,
      );
      expect(envText).toContain(
        `NEXT_PUBLIC_OPENBET_CORE_ADDRESS=${getAddress(ADDRESSES.core)}`,
      );
      expect(envText).toContain("NEXT_PUBLIC_OPENBET_CHAIN_ID=31337");

      // Failed bytecode verification aborts before writing manifests or env output.
      const failRepo = makeTempRepo();
      writeBroadcastFile(
        failRepo,
        "DeployLocalDev.s.sol",
        31337,
        makeBroadcast(31337, { includeOrder: true, includeNativeRouter: true }),
      );
      failAddress = getAddress(ADDRESSES.order);
      const failedRun = await runSyncCli(
        [
          "--repo-root",
          failRepo,
          "--chain",
          "31337",
          "--script",
          "DeployLocalDev.s.sol",
          "--env-out",
          ".env.local",
          "--rpc-url",
          rpcUrl,
        ],
        failRepo,
      );
      expect(failedRun.code).not.toBe(0);
      expect(failedRun.stderr).toMatch(/bytecode verification failed|eth_getCode/i);
      expect(fs.existsSync(path.join(failRepo, "deployments", "31337.json"))).toBe(false);
      expect(fs.existsSync(path.join(failRepo, "web", "src", "config", "deployments.json"))).toBe(
        false,
      );
      expect(fs.existsSync(path.join(failRepo, ".env.local"))).toBe(false);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("keeps legacy v1.0 and v1.1 broadcasts without OpenBetOrder/OpenBetNativeRouter valid", async () => {
    const legacyParsed = parseBroadcastDeployment(makeBroadcast(8453));
    expect("order" in legacyParsed.contracts).toBe(false);
    expect("nativeRouter" in legacyParsed.contracts).toBe(false);
    const envText = buildDeploymentEnv(8453, legacyParsed.contracts);
    expect(envText).not.toContain("NEXT_PUBLIC_OPENBET_ORDER_ADDRESS");
    expect(envText).not.toContain("NEXT_PUBLIC_OPENBET_NATIVE_ROUTER_ADDRESS");
    expect(envText).toContain(`NEXT_PUBLIC_OPENBET_CORE_ADDRESS=${getAddress(ADDRESSES.core)}`);

    const repoRoot = makeTempRepo();
    writeBroadcastFile(repoRoot, "DeployOpenBet.s.sol", 8453, makeBroadcast(8453));
    const requested: string[] = [];
    const fetchImpl = async (_url: string, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body ?? "{}"));
      requested.push(String(request.params?.[0]));
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: request.id, result: "0x60006000" }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    const result = await syncDeploymentWithVerification({
      repoRoot,
      chainId: 8453,
      script: "DeployOpenBet.s.sol",
      envOutPath: ".env.local",
      rpcUrl: "http://mock-rpc.local",
      fetchImpl,
      updatedAt: "2026-02-01T00:00:00.000Z",
    });
    const direct = await syncDeployment({
      repoRoot,
      chainId: 8453,
      script: "DeployOpenBet.s.sol",
      envOutPath: ".env.local",
      rpcUrl: "http://mock-rpc.local",
      fetchImpl,
      updatedAt: "2026-02-01T00:00:00.000Z",
    });
    expect(direct.entry.contracts.core).toBe(getAddress(ADDRESSES.core));
    expect(result.entry.contracts.order).toBeUndefined();
    expect(result.entry.contracts.nativeRouter).toBeUndefined();
    expect(requested).toContain(getAddress(ADDRESSES.core));
    expect(requested).toContain(getAddress(ADDRESSES.pool));
    expect(requested).not.toContain(getAddress(ADDRESSES.order));
    expect(requested).not.toContain(getAddress(ADDRESSES.nativeRouter));
    const envFile = fs.readFileSync(path.join(repoRoot, ".env.local"), "utf8");
    expect(envFile).not.toContain("NEXT_PUBLIC_OPENBET_ORDER_ADDRESS");
    expect(envFile).not.toContain("NEXT_PUBLIC_OPENBET_NATIVE_ROUTER_ADDRESS");

    // v1.1 fixture with OptimisticBondResolver remains valid too.
    const v11 = parseBroadcastDeployment(makeBroadcast(31337, { includeOptimistic: true }));
    expect(v11.contracts.optimisticBondResolver).toBe(getAddress(ADDRESSES.optimisticBondResolver));
    expect("order" in v11.contracts).toBe(false);
    expect("nativeRouter" in v11.contracts).toBe(false);
    const v11Env = buildDeploymentEnv(31337, v11.contracts);
    expect(v11Env).toContain(
      `NEXT_PUBLIC_OPENBET_OPTIMISTIC_RESOLVER_ADDRESS=${getAddress(ADDRESSES.optimisticBondResolver)}`,
    );
    expect(v11Env).not.toContain("NEXT_PUBLIC_OPENBET_ORDER_ADDRESS");
    expect(v11Env).not.toContain("NEXT_PUBLIC_OPENBET_NATIVE_ROUTER_ADDRESS");

    await expect(
      verifyDeploymentBytecode({
        rpcUrl: "http://mock-rpc.local",
        contracts: { order: ADDRESSES.order },
        fetchImpl: async () =>
          new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      }),
    ).rejects.toThrow(/bytecode verification failed/i);
  });
});
