import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sha256 } from "@noble/hashes/sha2";
import { afterEach, describe, expect, it } from "vitest";

import { encodeBase58 } from "../solana/base58";

// @ts-ignore -- sync-solana-deployment.mjs is plain ESM JavaScript without type declarations.
import {
  buildSolanaDeploymentEntry,
  mergeSolanaDeploymentRegistry,
  parseSolanaDeploymentReceipt,
  readSolanaLockMetadata,
  syncSolanaDeployment,
  withSolanaSyncLock,
// @ts-ignore -- declaration file is intentionally absent for this plain ESM script.
} from "../../scripts/sync-solana-deployment.mjs";

const SCRIPT_PATH = fileURLToPath(new URL("../../scripts/sync-solana-deployment.mjs", import.meta.url));

const SYS_PROGRAM_ID = "11111111111111111111111111111111";
const PROGRAM_BY_CLUSTER: Record<string, string> = {
  "mainnet-beta": "H6ZhbAvc22DjNM981nLyHke2dQdnsLkAG3HBFAt6Cb9g",
  devnet: "93ZkegoCZ21W4mjcfyBH4yhTkWCumcN2kamGYotqmDiw",
  localnet: "FCFxJgvQWykaXFSWS7bp4NZLQUcanrqe3oLMTGo79aNJ",
};
const UPGRADE_AUTHORITY = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const OTHER_AUTHORITY = "4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T";
const DEPLOYMENT_SIGNATURE = encodeBase58(new Uint8Array(64).fill(7));

function genesisHashFor(cluster: string): string {
  return encodeBase58(sha256(new TextEncoder().encode(`openbet-genesis-${cluster}`)));
}
const GENESIS_HASHES: Record<string, string> = {
  "mainnet-beta": genesisHashFor("mainnet-beta"),
  devnet: genesisHashFor("devnet"),
  localnet: genesisHashFor("localnet"),
};

const tempDirs: string[] = [];

function makeTempRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openbet-solana-sync-"));
  tempDirs.push(dir);
  return dir;
}

function makeReceipt(cluster: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    cluster,
    programId: PROGRAM_BY_CLUSTER[cluster],
    deploymentSignature: DEPLOYMENT_SIGNATURE,
    slot: 123456,
    executable: true,
    dataLen: 345678,
    upgradeAuthority: null,
    genesisHash: GENESIS_HASHES[cluster],
    binarySha256: "a".repeat(64),
    deployedAt: "2026-02-01T00:00:00Z",
    ...overrides,
  };
}

function writeReceiptFile(repoRoot: string, cluster: string, receipt: Record<string, unknown>): string {
  const dir = path.join(repoRoot, "solana", "target", "deploy");
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, `receipt-${cluster}.json`);
  fs.writeFileSync(filePath, `${JSON.stringify(receipt, null, 2)}\n`, "utf8");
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

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("sync-solana-deployment", () => {
  it("validates and normalizes a confirmed receipt", () => {
    expect(parseSolanaDeploymentReceipt(makeReceipt("devnet"))).toEqual({
      cluster: "devnet",
      programId: PROGRAM_BY_CLUSTER.devnet,
      deploymentSignature: DEPLOYMENT_SIGNATURE,
      slot: 123456,
      executable: true,
      dataLen: 345678,
      upgradeAuthority: null,
      genesisHash: GENESIS_HASHES.devnet,
      binarySha256: "a".repeat(64),
      deployedAt: "2026-02-01T00:00:00Z",
    });
    // "none" upgrade authority is normalized to null.
    expect(
      parseSolanaDeploymentReceipt(makeReceipt("mainnet-beta", { upgradeAuthority: "none" })).upgradeAuthority,
    ).toBeNull();
    expect(
      parseSolanaDeploymentReceipt(makeReceipt("devnet", { upgradeAuthority: UPGRADE_AUTHORITY }))
        .upgradeAuthority,
    ).toBe(UPGRADE_AUTHORITY);
  });

  it("rejects simulated, malformed, or System Program receipts", () => {
    expect(() => parseSolanaDeploymentReceipt(null)).toThrow(/JSON object/i);
    expect(() => parseSolanaDeploymentReceipt(makeReceipt("testnet"))).toThrow(/cluster/i);
    expect(() =>
      parseSolanaDeploymentReceipt(makeReceipt("devnet", { programId: SYS_PROGRAM_ID })),
    ).toThrow(/System Program/i);
    expect(() =>
      parseSolanaDeploymentReceipt(makeReceipt("devnet", { programId: "not-a-pubkey" })),
    ).toThrow(/programId/);
    expect(() =>
      parseSolanaDeploymentReceipt(makeReceipt("devnet", { executable: false })),
    ).toThrow(/executable/i);
    expect(() =>
      parseSolanaDeploymentReceipt(makeReceipt("devnet", { executable: "true" })),
    ).toThrow(/executable/i);
    expect(() => parseSolanaDeploymentReceipt(makeReceipt("devnet", { dataLen: 0 }))).toThrow(
      /dataLen/,
    );
    expect(() => parseSolanaDeploymentReceipt(makeReceipt("devnet", { slot: -1 }))).toThrow(/slot/);
    expect(() =>
      parseSolanaDeploymentReceipt(makeReceipt("devnet", { slot: 1.5 })),
    ).toThrow(/slot/);
    expect(() =>
      parseSolanaDeploymentReceipt(makeReceipt("devnet", { deploymentSignature: "" })),
    ).toThrow(/deploymentSignature/);
    expect(() =>
      parseSolanaDeploymentReceipt(
        makeReceipt("devnet", { deploymentSignature: encodeBase58(new Uint8Array(32)) }),
      ),
    ).toThrow(/64 bytes/);
    expect(() =>
      parseSolanaDeploymentReceipt(makeReceipt("devnet", { genesisHash: "0OIl" })),
    ).toThrow(/Base58/i);
    expect(() =>
      parseSolanaDeploymentReceipt(makeReceipt("devnet", { binarySha256: "zz" })),
    ).toThrow(/binarySha256/);
    expect(() =>
      parseSolanaDeploymentReceipt(makeReceipt("devnet", { deployedAt: "yesterday" })),
    ).toThrow(/deployedAt/);
  });

  it("refuses an upgradeable mainnet-beta program but accepts upgradeable devnet/localnet", () => {
    expect(() =>
      parseSolanaDeploymentReceipt(
        makeReceipt("mainnet-beta", { upgradeAuthority: UPGRADE_AUTHORITY }),
      ),
    ).toThrow(/Refusing to publish an upgradeable mainnet-beta program/i);
    expect(() =>
      parseSolanaDeploymentReceipt(makeReceipt("mainnet-beta", { upgradeAuthority: "not-a-key" })),
    ).toThrow(/upgradeAuthority/);
    expect(
      parseSolanaDeploymentReceipt(makeReceipt("mainnet-beta", { upgradeAuthority: null }))
        .upgradeAuthority,
    ).toBeNull();
    expect(
      parseSolanaDeploymentReceipt(makeReceipt("devnet", { upgradeAuthority: UPGRADE_AUTHORITY }))
        .upgradeAuthority,
    ).toBe(UPGRADE_AUTHORITY);
    expect(
      parseSolanaDeploymentReceipt(makeReceipt("localnet", { upgradeAuthority: OTHER_AUTHORITY }))
        .upgradeAuthority,
    ).toBe(OTHER_AUTHORITY);
  });

  it("writes the canonical manifest and registry for a confirmed deployment", () => {
    const repoRoot = makeTempRepo();
    writeReceiptFile(repoRoot, "devnet", makeReceipt("devnet"));

    const result = syncSolanaDeployment({
      repoRoot,
      cluster: "devnet",
      updatedAt: "2026-02-01T01:02:03.000Z",
    });

    expect(result.cluster).toBe("devnet");
    expect(result.entry).toEqual({
      cluster: "devnet",
      programId: PROGRAM_BY_CLUSTER.devnet,
      deploymentSignature: DEPLOYMENT_SIGNATURE,
      slot: 123456,
      executable: true,
      dataLen: 345678,
      upgradeAuthority: null,
      genesisHash: GENESIS_HASHES.devnet,
      binarySha256: "a".repeat(64),
      deployedAt: "2026-02-01T00:00:00Z",
      updatedAt: "2026-02-01T01:02:03.000Z",
    });

    const canonicalPath = path.join(repoRoot, "deployments", "solana-devnet.json");
    const registryPath = path.join(repoRoot, "web", "src", "config", "solana-deployments.json");
    expect(result.canonicalPath).toBe(canonicalPath);
    expect(result.registryPath).toBe(registryPath);
    expect(JSON.parse(fs.readFileSync(canonicalPath, "utf8"))).toEqual(result.entry);
    expect(JSON.parse(fs.readFileSync(registryPath, "utf8"))).toEqual({ devnet: result.entry });
    expect(fs.existsSync(path.join(repoRoot, "deployments", ".sync-solana-deployment.lock"))).toBe(false);
  });

  it("rejects an unconfirmed receipt on disk and writes nothing", () => {
    const repoRoot = makeTempRepo();
    const failed = makeReceipt("devnet", { executable: false });
    const receiptPath = writeReceiptFile(repoRoot, "devnet", failed);

    expect(() => syncSolanaDeployment({ repoRoot, receiptPath })).toThrow(/executable/i);
    expect(fs.existsSync(path.join(repoRoot, "deployments", "solana-devnet.json"))).toBe(false);
    expect(
      fs.existsSync(path.join(repoRoot, "web", "src", "config", "solana-deployments.json")),
    ).toBe(false);

    const mainnetRepo = makeTempRepo();
    writeReceiptFile(
      mainnetRepo,
      "mainnet-beta",
      makeReceipt("mainnet-beta", { upgradeAuthority: UPGRADE_AUTHORITY }),
    );
    expect(() => syncSolanaDeployment({ repoRoot: mainnetRepo, cluster: "mainnet-beta" })).toThrow(
      /upgradeable mainnet-beta program/i,
    );
    expect(fs.existsSync(path.join(mainnetRepo, "deployments", "solana-mainnet-beta.json"))).toBe(
      false,
    );
  });

  it("merges clusters, is idempotent, and rejects cross-cluster programId reuse", () => {
    const repoRoot = makeTempRepo();
    writeReceiptFile(repoRoot, "devnet", makeReceipt("devnet"));
    writeReceiptFile(repoRoot, "mainnet-beta", makeReceipt("mainnet-beta"));
    writeReceiptFile(repoRoot, "localnet", makeReceipt("localnet"));

    const devnet = syncSolanaDeployment({
      repoRoot,
      cluster: "devnet",
      updatedAt: "2026-02-01T00:00:00.000Z",
    });
    const mainnet = syncSolanaDeployment({
      repoRoot,
      cluster: "mainnet-beta",
      updatedAt: "2026-02-02T00:00:00.000Z",
    });
    let registry = JSON.parse(fs.readFileSync(devnet.registryPath, "utf8"));
    expect(Object.keys(registry).sort()).toEqual(["devnet", "mainnet-beta"]);
    expect(registry.devnet).toEqual(devnet.entry);
    expect(registry["mainnet-beta"]).toEqual(mainnet.entry);

    // Re-syncing devnet replaces only its own entry.
    const devnetAgain = syncSolanaDeployment({
      repoRoot,
      cluster: "devnet",
      updatedAt: "2026-02-03T00:00:00.000Z",
    });
    registry = JSON.parse(fs.readFileSync(devnet.registryPath, "utf8"));
    expect(registry.devnet.updatedAt).toBe("2026-02-03T00:00:00.000Z");
    expect(registry["mainnet-beta"]).toEqual(mainnet.entry);

    // Reusing devnet's programId on localnet is forbidden.
    writeReceiptFile(
      repoRoot,
      "localnet",
      makeReceipt("localnet", { programId: PROGRAM_BY_CLUSTER.devnet }),
    );
    expect(() =>
      syncSolanaDeployment({ repoRoot, cluster: "localnet" }),
    ).toThrow(
      `Cross-cluster programId reuse forbidden: ${PROGRAM_BY_CLUSTER.devnet} is already used on devnet`,
    );
    expect(fs.existsSync(path.join(repoRoot, "deployments", "solana-localnet.json"))).toBe(false);
    expect(devnetAgain.registry.devnet).toEqual(devnetAgain.entry);
  });

  it("rejects cross-cluster reuse discovered from canonical manifests after a crash", () => {
    const repoRoot = makeTempRepo();
    const deploymentsDir = path.join(repoRoot, "deployments");
    fs.mkdirSync(deploymentsDir, { recursive: true });
    const devnetEntry = buildSolanaDeploymentEntry({
      receipt: makeReceipt("devnet"),
      updatedAt: "2026-02-01T00:00:00.000Z",
    });
    fs.writeFileSync(
      path.join(deploymentsDir, "solana-devnet.json"),
      `${JSON.stringify(devnetEntry, null, 2)}\n`,
      "utf8",
    );

    // New localnet deployment accidentally reuses devnet's programId.
    writeReceiptFile(
      repoRoot,
      "localnet",
      makeReceipt("localnet", { programId: PROGRAM_BY_CLUSTER.devnet }),
    );
    expect(() => syncSolanaDeployment({ repoRoot, cluster: "localnet" })).toThrow(
      /Cross-cluster programId reuse forbidden/,
    );
  });

  it("merges via mergeSolanaDeploymentRegistry without dropping other clusters", () => {
    const devnetEntry = buildSolanaDeploymentEntry({
      receipt: makeReceipt("devnet"),
      updatedAt: "2026-02-01T00:00:00.000Z",
    });
    const localnetEntry = buildSolanaDeploymentEntry({
      receipt: makeReceipt("localnet", { upgradeAuthority: UPGRADE_AUTHORITY }),
      updatedAt: "2026-02-02T00:00:00.000Z",
    });
    const merged = mergeSolanaDeploymentRegistry({ devnet: devnetEntry }, "localnet", localnetEntry);
    expect(merged).toEqual({ devnet: devnetEntry, localnet: localnetEntry });
    expect(() => mergeSolanaDeploymentRegistry([], "localnet", localnetEntry)).toThrow(/JSON object/i);
    expect(() => mergeSolanaDeploymentRegistry({}, "testnet", localnetEntry)).toThrow(/cluster/i);
    expect(() =>
      mergeSolanaDeploymentRegistry(
        { devnet: devnetEntry },
        "localnet",
        buildSolanaDeploymentEntry({
          receipt: makeReceipt("localnet", { programId: PROGRAM_BY_CLUSTER.devnet }),
        }),
      ),
    ).toThrow(/Cross-cluster programId reuse forbidden/);
  });

  it("rejects symlinked receipts, outputs, ancestors, and in-repo ..evil symlinks", () => {
    const repoRoot = makeTempRepo();
    const receiptPath = writeReceiptFile(repoRoot, "devnet", makeReceipt("devnet"));
    const outsidePath = path.join(makeTempRepo(), "outside.json");
    fs.writeFileSync(outsidePath, '{"untouched":true}\n', "utf8");

    const linkedReceipt = path.join(repoRoot, "linked-receipt.json");
    fs.symlinkSync(receiptPath, linkedReceipt);
    expect(() => syncSolanaDeployment({ repoRoot, receiptPath: linkedReceipt })).toThrow(
      /symbolic link/i,
    );

    const deploymentsDir = path.join(repoRoot, "deployments");
    fs.mkdirSync(deploymentsDir, { recursive: true });
    const canonicalPath = path.join(deploymentsDir, "solana-devnet.json");
    fs.symlinkSync(outsidePath, canonicalPath);
    expect(() => syncSolanaDeployment({ repoRoot, receiptPath })).toThrow(/symbolic link/i);
    expect(fs.readFileSync(outsidePath, "utf8")).toBe('{"untouched":true}\n');
    fs.rmSync(canonicalPath);

    const configDir = path.join(repoRoot, "web", "src", "config");
    fs.mkdirSync(configDir, { recursive: true });
    const registryPath = path.join(configDir, "solana-deployments.json");
    fs.symlinkSync(outsidePath, registryPath);
    expect(() => syncSolanaDeployment({ repoRoot, receiptPath })).toThrow(/symbolic link/i);
    expect(fs.readFileSync(outsidePath, "utf8")).toBe('{"untouched":true}\n');
    expect(fs.existsSync(canonicalPath)).toBe(false);

    const repoRoot2 = makeTempRepo();
    const outsideWebDir = path.join(makeTempRepo(), "web");
    fs.mkdirSync(path.join(outsideWebDir, "src", "config"), { recursive: true });
    writeReceiptFile(repoRoot2, "devnet", makeReceipt("devnet"));
    fs.symlinkSync(outsideWebDir, path.join(repoRoot2, "web"));
    expect(() => syncSolanaDeployment({ repoRoot: repoRoot2, cluster: "devnet" })).toThrow(
      /symbolic link/i,
    );
    expect(fs.existsSync(path.join(outsideWebDir, "src", "config", "solana-deployments.json"))).toBe(
      false,
    );

    const repoRoot3 = makeTempRepo();
    const outsideDir = makeTempRepo();
    writeReceiptFile(repoRoot3, "devnet", makeReceipt("devnet"));
    fs.symlinkSync(outsideDir, path.join(repoRoot3, "..evil"));
    expect(() =>
      syncSolanaDeployment({
        repoRoot: repoRoot3,
        cluster: "devnet",
        deploymentsDir: "..evil/a/b",
      }),
    ).toThrow(/symbolic link/i);
    expect(fs.existsSync(path.join(outsideDir, "a", "b", "solana-devnet.json"))).toBe(false);
  });

  it.skipIf(typeof process.getuid === "function" && process.getuid() === 0)(
    "rolls back the canonical manifest when staging the registry fails",
    () => {
      const repoRoot = makeTempRepo();
      writeReceiptFile(repoRoot, "devnet", makeReceipt("devnet"));
      const configDir = path.join(repoRoot, "web", "src", "config");
      fs.mkdirSync(configDir, { recursive: true });
      fs.chmodSync(configDir, 0o555);
      try {
        expect(() => syncSolanaDeployment({ repoRoot, cluster: "devnet" })).toThrow();
        expect(fs.existsSync(path.join(repoRoot, "deployments", "solana-devnet.json"))).toBe(false);
        expect(
          fs.existsSync(path.join(repoRoot, "deployments", ".sync-solana-deployment.lock")),
        ).toBe(false);
        expect(fs.readdirSync(path.join(repoRoot, "deployments"))).toEqual([]);
      } finally {
        fs.chmodSync(configDir, 0o755);
      }

      const priorRepoRoot = makeTempRepo();
      writeReceiptFile(priorRepoRoot, "devnet", makeReceipt("devnet"));
      const priorDeploymentsDir = path.join(priorRepoRoot, "deployments");
      fs.mkdirSync(priorDeploymentsDir, { recursive: true });
      const priorCanonicalPath = path.join(priorDeploymentsDir, "solana-devnet.json");
      const priorContent = '{"cluster":"devnet","marker":"prior"}\n';
      fs.writeFileSync(priorCanonicalPath, priorContent, "utf8");
      const priorConfigDir = path.join(priorRepoRoot, "web", "src", "config");
      fs.mkdirSync(priorConfigDir, { recursive: true });
      fs.chmodSync(priorConfigDir, 0o555);
      try {
        expect(() =>
          syncSolanaDeployment({ repoRoot: priorRepoRoot, cluster: "devnet" }),
        ).toThrow();
        expect(fs.readFileSync(priorCanonicalPath, "utf8")).toBe(priorContent);
        expect(fs.existsSync(path.join(priorConfigDir, "solana-deployments.json"))).toBe(false);
        expect(
          fs.existsSync(path.join(priorDeploymentsDir, ".sync-solana-deployment.lock")),
        ).toBe(false);
      } finally {
        fs.chmodSync(priorConfigDir, 0o755);
      }
    },
  );

  it("reconciles canonical manifests ahead of the registry after a crash between renames", () => {
    const repoRoot = makeTempRepo();
    const deploymentsDir = path.join(repoRoot, "deployments");
    const registryPath = path.join(repoRoot, "web", "src", "config", "solana-deployments.json");
    fs.mkdirSync(deploymentsDir, { recursive: true });
    fs.mkdirSync(path.dirname(registryPath), { recursive: true });

    const entryV1 = buildSolanaDeploymentEntry({
      receipt: makeReceipt("devnet"),
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    const entryV2 = buildSolanaDeploymentEntry({
      receipt: makeReceipt("devnet", { slot: 999999 }),
      updatedAt: "2026-01-02T00:00:00.000Z",
    });
    const canonicalV2 = { ...entryV2, legacyMarker: "preserved" };
    fs.writeFileSync(
      path.join(deploymentsDir, "solana-devnet.json"),
      `${JSON.stringify(canonicalV2, null, 2)}\n`,
      "utf8",
    );
    fs.writeFileSync(registryPath, `${JSON.stringify({ devnet: entryV1 }, null, 2)}\n`, "utf8");
    writeReceiptFile(repoRoot, "localnet", makeReceipt("localnet"));

    const result = syncSolanaDeployment({
      repoRoot,
      cluster: "localnet",
      updatedAt: "2026-01-03T00:00:00.000Z",
    });

    const registry = JSON.parse(fs.readFileSync(registryPath, "utf8"));
    expect(registry.devnet).toEqual(canonicalV2);
    expect(registry.devnet.legacyMarker).toBe("preserved");
    expect(registry.devnet.slot).toBe(999999);
    expect(registry.localnet).toEqual(result.entry);
  });

  it("ignores malformed, mismatched, and non-Solana manifest files during reconciliation", () => {
    const repoRoot = makeTempRepo();
    const deploymentsDir = path.join(repoRoot, "deployments");
    const registryPath = path.join(repoRoot, "web", "src", "config", "solana-deployments.json");
    fs.mkdirSync(deploymentsDir, { recursive: true });
    fs.mkdirSync(path.dirname(registryPath), { recursive: true });

    const devnetEntry = buildSolanaDeploymentEntry({
      receipt: makeReceipt("devnet"),
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    fs.writeFileSync(
      path.join(deploymentsDir, "solana-devnet.json"),
      `${JSON.stringify(devnetEntry, null, 2)}\n`,
      "utf8",
    );
    fs.writeFileSync(path.join(deploymentsDir, "solana-testnet.json"), "{}\n", "utf8");
    fs.writeFileSync(path.join(deploymentsDir, "solana-devnet-copy.json"), "{}\n", "utf8");
    fs.writeFileSync(
      path.join(deploymentsDir, "solana-localnet.json"),
      `${JSON.stringify({ ...devnetEntry, cluster: "devnet" }, null, 2)}\n`,
      "utf8",
    );
    fs.writeFileSync(path.join(deploymentsDir, "31337.json"), '{"chainId":31337}\n', "utf8");
    fs.writeFileSync(registryPath, `${JSON.stringify({ devnet: devnetEntry }, null, 2)}\n`, "utf8");
    writeReceiptFile(repoRoot, "localnet", makeReceipt("localnet"));

    const result = syncSolanaDeployment({
      repoRoot,
      cluster: "localnet",
      updatedAt: "2026-01-04T00:00:00.000Z",
    });
    const registry = JSON.parse(fs.readFileSync(registryPath, "utf8"));
    expect(Object.keys(registry).sort()).toEqual(["devnet", "localnet"]);
    expect(registry.devnet).toEqual(devnetEntry);
    expect(registry.localnet).toEqual(result.entry);
  });

  it("serializes concurrent multi-cluster syncs and releases the lock", async () => {
    const repoRoot = makeTempRepo();
    writeReceiptFile(repoRoot, "devnet", makeReceipt("devnet"));
    writeReceiptFile(repoRoot, "mainnet-beta", makeReceipt("mainnet-beta"));

    const [devnetRun, mainnetRun] = await Promise.all([
      runSyncCli(["--repo-root", repoRoot, "--cluster", "devnet"], repoRoot),
      runSyncCli(["--repo-root", repoRoot, "--cluster", "mainnet-beta"], repoRoot),
    ]);
    expect(devnetRun.code, devnetRun.stderr).toBe(0);
    expect(mainnetRun.code, mainnetRun.stderr).toBe(0);

    const registryPath = path.join(repoRoot, "web", "src", "config", "solana-deployments.json");
    const registry = JSON.parse(fs.readFileSync(registryPath, "utf8"));
    expect(Object.keys(registry).sort()).toEqual(["devnet", "mainnet-beta"]);
    expect(registry.devnet.programId).toBe(PROGRAM_BY_CLUSTER.devnet);
    expect(registry["mainnet-beta"].programId).toBe(PROGRAM_BY_CLUSTER["mainnet-beta"]);
    expect(fs.existsSync(path.join(repoRoot, "deployments", "solana-devnet.json"))).toBe(true);
    expect(fs.existsSync(path.join(repoRoot, "deployments", "solana-mainnet-beta.json"))).toBe(true);
    expect(
      fs.existsSync(path.join(repoRoot, "deployments", ".sync-solana-deployment.lock")),
    ).toBe(false);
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
            `${JSON.stringify({ pid: process.pid, token: "self", createdAt: old.getTime() })}\n`,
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
            `${JSON.stringify({ pid: 999999, token: "dead", createdAt: Date.now() })}\n`,
            "utf8",
          );
        },
      },
    ];

    for (const scenario of scenarios) {
      const repoRoot = makeTempRepo();
      writeReceiptFile(repoRoot, "devnet", makeReceipt("devnet"));
      const deploymentsDir = path.join(repoRoot, "deployments");
      fs.mkdirSync(deploymentsDir, { recursive: true });
      const lockPath = path.join(deploymentsDir, ".sync-solana-deployment.lock");
      scenario.write(lockPath);

      const startedAt = Date.now();
      const result = syncSolanaDeployment({ repoRoot, cluster: "devnet" });
      expect(Date.now() - startedAt, scenario.name).toBeLessThan(2000);
      expect(result.cluster, scenario.name).toBe("devnet");
      expect(fs.existsSync(lockPath), scenario.name).toBe(false);
      expect(fs.existsSync(`${lockPath}.reclaim`), scenario.name).toBe(false);
      const registry = JSON.parse(fs.readFileSync(result.registryPath, "utf8"));
      expect(registry.devnet, scenario.name).toEqual(result.entry);
    }
  });

  it("refuses to delete a successor lock whose token/inode belongs to another owner", () => {
    const dir = makeTempRepo();
    const lockPath = path.join(dir, ".sync-solana-deployment.lock");
    const foreign = { pid: process.pid, token: "successor-token", createdAt: Date.now() };
    let successorIno: number | null = null;

    withSolanaSyncLock(lockPath, "Solana sync lock", () => {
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
    expect(readSolanaLockMetadata(lockPath)).toEqual(foreign);
    expect(fs.lstatSync(lockPath).ino).toBe(successorIno);
  });

  it("runs as a CLI with --receipt and --help", () => {
    const repoRoot = makeTempRepo();
    const receiptPath = writeReceiptFile(repoRoot, "mainnet-beta", makeReceipt("mainnet-beta"));

    const stdout = execFileSync(
      process.execPath,
      [SCRIPT_PATH, "--repo-root", repoRoot, "--receipt", receiptPath],
      { encoding: "utf8", cwd: repoRoot },
    );
    expect(stdout).toContain("Synced Solana cluster mainnet-beta");
    expect(stdout).toContain(PROGRAM_BY_CLUSTER["mainnet-beta"]);
    const canonical = JSON.parse(
      fs.readFileSync(path.join(repoRoot, "deployments", "solana-mainnet-beta.json"), "utf8"),
    );
    expect(canonical.programId).toBe(PROGRAM_BY_CLUSTER["mainnet-beta"]);
    expect(canonical.upgradeAuthority).toBeNull();

    const help = execFileSync(process.execPath, [SCRIPT_PATH, "--help"], { encoding: "utf8" });
    expect(help).toContain("--receipt");
    expect(help).toContain("--cluster");
  });

  it("rejects a cluster flag that disagrees with the receipt", () => {
    const repoRoot = makeTempRepo();
    const receiptPath = writeReceiptFile(repoRoot, "devnet", makeReceipt("devnet"));
    expect(() =>
      syncSolanaDeployment({ repoRoot, receiptPath, cluster: "mainnet-beta" }),
    ).toThrow(/Cluster mismatch/);
    expect(fs.existsSync(path.join(repoRoot, "deployments", "solana-devnet.json"))).toBe(false);
  });
});
