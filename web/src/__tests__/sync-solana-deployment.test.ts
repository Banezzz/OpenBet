import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sha256 } from "@noble/hashes/sha2";
import { afterEach, describe, expect, it } from "vitest";

import { encodeBase58, pubkeyToBytes } from "../solana/base58";
import { encodeU64LE } from "../solana/bytes";
import { deriveProgramDataAddress } from "../solana/pda";

// @ts-ignore -- sync-solana-deployment.mjs is plain ESM JavaScript without type declarations.
import {
  buildSolanaDeploymentEntry,
  DEVNET_GENESIS_HASH,
  MAINNET_BETA_GENESIS_HASH,
  mergeSolanaDeploymentRegistry,
  parseSolanaDeploymentReceipt,
  readSolanaLockMetadata,
  syncSolanaDeployment,
  withSolanaSyncLock,
// @ts-ignore -- declaration file is intentionally absent for this plain ESM script.
} from "../../scripts/sync-solana-deployment.mjs";

const SCRIPT_PATH = fileURLToPath(new URL("../../scripts/sync-solana-deployment.mjs", import.meta.url));
const TEST_REPO_ROOT = path.resolve(path.dirname(SCRIPT_PATH), "../..");
const DEPLOY_SCRIPT_SOURCE = path.join(TEST_REPO_ROOT, "solana", "scripts", "deploy-solana.sh");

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
  "mainnet-beta": MAINNET_BETA_GENESIS_HASH,
  devnet: DEVNET_GENESIS_HASH,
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

  it("cryptographically binds receipt genesisHash to the cluster", () => {
    expect(MAINNET_BETA_GENESIS_HASH).toBe("5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d");
    expect(DEVNET_GENESIS_HASH).toBe("EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG");

    expect(() =>
      parseSolanaDeploymentReceipt(
        makeReceipt("mainnet-beta", { genesisHash: DEVNET_GENESIS_HASH }),
      ),
    ).toThrow(
      /mainnet-beta receipt genesisHash must equal 5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d/,
    );
    expect(() =>
      parseSolanaDeploymentReceipt(
        makeReceipt("devnet", { genesisHash: MAINNET_BETA_GENESIS_HASH }),
      ),
    ).toThrow(/devnet receipt genesisHash must equal EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG/);
    expect(() =>
      parseSolanaDeploymentReceipt(
        makeReceipt("localnet", { genesisHash: MAINNET_BETA_GENESIS_HASH }),
      ),
    ).toThrow(/public cluster genesis hash/i);
    expect(() =>
      parseSolanaDeploymentReceipt(
        makeReceipt("localnet", { genesisHash: DEVNET_GENESIS_HASH }),
      ),
    ).toThrow(/public cluster genesis hash/i);

    expect(parseSolanaDeploymentReceipt(makeReceipt("mainnet-beta")).genesisHash).toBe(
      MAINNET_BETA_GENESIS_HASH,
    );
    expect(parseSolanaDeploymentReceipt(makeReceipt("devnet")).genesisHash).toBe(DEVNET_GENESIS_HASH);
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

  it("rejects mismatched registry cluster keys and normalized padded programId reuse", () => {
    const devnetEntry = buildSolanaDeploymentEntry({
      receipt: makeReceipt("devnet"),
      updatedAt: "2026-02-01T00:00:00.000Z",
    });
    const localnetEntry = buildSolanaDeploymentEntry({
      receipt: makeReceipt("localnet"),
      updatedAt: "2026-02-02T00:00:00.000Z",
    });

    expect(() =>
      mergeSolanaDeploymentRegistry(
        {
          devnet: {
            ...devnetEntry,
            cluster: "localnet",
          },
        },
        "localnet",
        localnetEntry,
      ),
    ).toThrow(/cluster mismatch/i);

    const paddedDevnet = {
      ...devnetEntry,
      programId: ` ${PROGRAM_BY_CLUSTER.devnet} `,
    };
    expect(() =>
      mergeSolanaDeploymentRegistry({ devnet: paddedDevnet }, "localnet", {
        ...localnetEntry,
        programId: PROGRAM_BY_CLUSTER.devnet,
      }),
    ).toThrow(/Cross-cluster programId reuse forbidden/);

    const duplicateMainnet = {
      ...devnetEntry,
      cluster: "mainnet-beta",
      genesisHash: GENESIS_HASHES["mainnet-beta"],
    };
    expect(() =>
      mergeSolanaDeploymentRegistry(
        { devnet: paddedDevnet, "mainnet-beta": duplicateMainnet },
        "localnet",
        localnetEntry,
      ),
    ).toThrow(/Cross-cluster programId reuse forbidden/);

    const normalized = mergeSolanaDeploymentRegistry(
      { devnet: paddedDevnet },
      "localnet",
      localnetEntry,
    );
    expect(normalized.devnet.programId).toBe(PROGRAM_BY_CLUSTER.devnet);
    expect(normalized.localnet.programId).toBe(PROGRAM_BY_CLUSTER.localnet);

    const repoRoot = makeTempRepo();
    const deploymentsDir = path.join(repoRoot, "deployments");
    fs.mkdirSync(deploymentsDir, { recursive: true });
    fs.writeFileSync(
      path.join(deploymentsDir, "solana-devnet.json"),
      `${JSON.stringify(paddedDevnet, null, 2)}\n`,
      "utf8",
    );
    writeReceiptFile(
      repoRoot,
      "localnet",
      makeReceipt("localnet", { programId: PROGRAM_BY_CLUSTER.devnet }),
    );
    expect(() => syncSolanaDeployment({ repoRoot, cluster: "localnet" })).toThrow(
      /Cross-cluster programId reuse forbidden/,
    );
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

  interface MockProgramDataState {
    readonly present?: boolean;
    readonly authority: string | null;
    readonly slot: number;
    readonly dataLen: number;
  }

  interface RecordedRpcRequest {
    readonly method: string;
    readonly params: unknown[];
  }

  interface MockSolanaRpcOptions {
    readonly getGenesisHash: () => string;
    readonly programId: string;
    readonly programDataAddress: string;
    readonly getProgramData: () => MockProgramDataState;
    readonly programAccountUnavailableReads?: number;
  }

  async function startMockSolanaRpc(
    options: MockSolanaRpcOptions,
  ): Promise<{ url: string; close: () => Promise<void>; requests: RecordedRpcRequest[] }> {
    const requests: RecordedRpcRequest[] = [];
    let programAccountReads = 0;
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk: Buffer) => {
        body += chunk.toString("utf8");
      });
      req.on("end", () => {
        let payload: { id?: unknown; method?: string; params?: unknown[] };
        try {
          payload = JSON.parse(body) as { id?: unknown; method?: string; params?: unknown[] };
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: null,
              error: { code: -32700, message: "Parse error" },
            }),
          );
          return;
        }
        const id = payload.id ?? 1;
        const method = payload.method ?? "";
        const params = Array.isArray(payload.params) ? payload.params : [];
        requests.push({ method, params });
        let result: unknown;
        if (method === "getGenesisHash") {
          result = options.getGenesisHash();
        } else if (method === "getAccountInfo") {
          const pubkey = String(params[0] ?? "");
          if (pubkey === options.programId) {
            programAccountReads += 1;
            if (programAccountReads <= (options.programAccountUnavailableReads ?? 0)) {
              result = { context: { slot: 1 }, value: null };
            } else {
              const programAccount = new Uint8Array(36);
              programAccount.set([2, 0, 0, 0], 0);
              programAccount.set(pubkeyToBytes(options.programDataAddress), 4);
              result = {
                context: { slot: 1 },
                value: {
                  data: [Buffer.from(programAccount).toString("base64"), "base64"],
                  executable: true,
                  lamports: 1,
                  owner: "BPFLoaderUpgradeab1e11111111111111111111111",
                  rentEpoch: 0,
                  space: 36,
                },
              };
            }
          } else if (pubkey === options.programDataAddress) {
            const state = options.getProgramData();
            if (state.present === false) {
              result = { context: { slot: 1 }, value: null };
            } else {
              const data = new Uint8Array(45 + 16);
              data.set([3, 0, 0, 0], 0);
              data.set(encodeU64LE(BigInt(state.slot)), 4);
              if (state.authority === null) {
                data[12] = 0;
              } else {
                data[12] = 1;
                data.set(pubkeyToBytes(state.authority), 13);
              }
              result = {
                context: { slot: 1 },
                value: {
                  data: [Buffer.from(data).toString("base64"), "base64"],
                  executable: false,
                  lamports: 1,
                  owner: "BPFLoaderUpgradeab1e11111111111111111111111",
                  rentEpoch: 0,
                  space: state.dataLen,
                },
              };
            }
          } else {
            result = { context: { slot: 1 }, value: null };
          }
        } else {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id,
              error: { code: -32601, message: `no handler: ${method}` },
            }),
          );
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") {
      server.close();
      throw new Error("Mock Solana RPC server did not expose a TCP address");
    }
    return {
      url: `http://127.0.0.1:${address.port}`,
      requests,
      close: () =>
        new Promise<void>((resolve, reject) => {
          server.close((error) => {
            if (error) reject(error);
            else resolve();
          });
        }),
    };
  }

  function writeExecutableScript(filePath: string, content: string): void {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content, { encoding: "utf8", mode: 0o755 });
    fs.chmodSync(filePath, 0o755);
  }

  interface DeployFixture {
    readonly repoRoot: string;
    readonly receiptPath: string;
    readonly soBytes: Uint8Array;
    readonly solanaBin: string;
    readonly keygenBin: string;
    readonly deployMarkerPath: string;
  }

  function makeDeployFixture(programId: string, showJson: Record<string, unknown>): DeployFixture {
    const repoRoot = makeTempRepo();
    const scriptDir = path.join(repoRoot, "solana", "scripts");
    fs.mkdirSync(scriptDir, { recursive: true });
    const deployScript = path.join(scriptDir, "deploy-solana.sh");
    fs.copyFileSync(DEPLOY_SCRIPT_SOURCE, deployScript);
    fs.chmodSync(deployScript, 0o755);

    const soPath = path.join(repoRoot, "solana", "target", "deploy", "openbet_solana.so");
    fs.mkdirSync(path.dirname(soPath), { recursive: true });
    const soBytes = new TextEncoder().encode("openbet-sbf-fixture-binary-v1");
    fs.writeFileSync(soPath, soBytes);

    const keypairPath = path.join(
      repoRoot,
      "solana",
      "deploy-keys",
      "openbet-mainnet-beta-keypair.json",
    );
    fs.mkdirSync(path.dirname(keypairPath), { recursive: true });
    fs.writeFileSync(keypairPath, "[]\n", "utf8");

    fs.mkdirSync(path.join(repoRoot, "web"), { recursive: true });
    fs.cpSync(path.join(TEST_REPO_ROOT, "web", "scripts"), path.join(repoRoot, "web", "scripts"), {
      recursive: true,
    });
    fs.symlinkSync(
      path.resolve(path.dirname(SCRIPT_PATH), "..", "node_modules"),
      path.join(repoRoot, "web", "node_modules"),
      "dir",
    );

    const stubsDir = path.join(repoRoot, "stubs");
    fs.mkdirSync(stubsDir, { recursive: true });
    const solanaBin = path.join(stubsDir, "solana");
    const deployMarkerPath = path.join(stubsDir, "program-deploy-invoked");
    writeExecutableScript(
      solanaBin,
      `#!/bin/sh
case "$1 $2" in
  "program deploy")
    case " $* " in
      *" --program-keypair "*)
        echo "error: Found argument '--program-keypair' which wasn't expected" >&2
        exit 1
        ;;
      *" --program-id "*)
        ;;
      *)
        echo "error: expected --program-id <PROGRAM_KEYPAIR>" >&2
        exit 1
        ;;
    esac
    : > '${deployMarkerPath}'
    printf '%s\\n' '${JSON.stringify({ programId, signature: DEPLOYMENT_SIGNATURE })}'
    ;;
  "program show")
    printf '%s\\n' '${JSON.stringify(showJson)}'
    ;;
  *)
    echo "unexpected solana invocation: $*" >&2
    exit 1
    ;;
esac
`,
    );
    const keygenBin = path.join(stubsDir, "solana-keygen");
    writeExecutableScript(
      keygenBin,
      `#!/bin/sh
if [ "$1" = "pubkey" ]; then
  printf '%s\\n' '${programId}'
  exit 0
fi
exit 0
`,
    );

    return {
      repoRoot,
      receiptPath: path.join(repoRoot, "solana", "target", "deploy", "receipt-mainnet-beta.json"),
      soBytes,
      solanaBin,
      keygenBin,
      deployMarkerPath,
    };
  }

  function runDeployScript(
    scriptPath: string,
    args: string[],
    env: Record<string, string>,
    cwd: string,
  ): Promise<{ code: number; stdout: string; stderr: string }> {
    return new Promise((resolve) => {
      const child = spawn(scriptPath, args, { cwd, env: { ...process.env, ...env } });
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
      child.on("error", (error) => resolve({ code: -1, stdout, stderr: `${stderr}${error.message}` }));
    });
  }

  it(
    "runs deploy-solana.sh for an initial deploy and refreshes the receipt after ProgramData finalization",
    async () => {
      const programId = PROGRAM_BY_CLUSTER["mainnet-beta"];
      const programDataAddress = deriveProgramDataAddress(programId);
      let programDataState: MockProgramDataState = {
        authority: UPGRADE_AUTHORITY,
        slot: 456789,
        dataLen: 98304,
      };
      const rpc = await startMockSolanaRpc({
        getGenesisHash: () => MAINNET_BETA_GENESIS_HASH,
        programId,
        programDataAddress,
        getProgramData: () => programDataState,
      });
      try {
        const fixture = makeDeployFixture(programId, {
          programId,
          authority: UPGRADE_AUTHORITY,
          lastDeploySlot: 456789,
          dataLen: 98304,
          programDataAddress,
        });

        const initialRun = await runDeployScript(
          path.join(fixture.repoRoot, "solana", "scripts", "deploy-solana.sh"),
          ["--cluster", "mainnet-beta", "--rpc-url", rpc.url],
          {
            ALLOW_UPGRADEABLE_NON_MAINNET: "true",
            SKIP_BUILD: "true",
            SKIP_SYNC: "true",
            RECEIPT_PATH: fixture.receiptPath,
            SOLANA_BIN: fixture.solanaBin,
            KEYGEN_BIN: fixture.keygenBin,
            NODE_BIN: process.execPath,
          },
          fixture.repoRoot,
        );
        expect(initialRun.code, initialRun.stderr).toBe(0);
        const initialReceipt = JSON.parse(fs.readFileSync(fixture.receiptPath, "utf8"));
        expect(initialReceipt).toMatchObject({
          cluster: "mainnet-beta",
          programId,
          deploymentSignature: DEPLOYMENT_SIGNATURE,
          slot: 456789,
          executable: true,
          dataLen: 98304,
          upgradeAuthority: UPGRADE_AUTHORITY,
          genesisHash: MAINNET_BETA_GENESIS_HASH,
          binarySha256: Buffer.from(sha256(fixture.soBytes)).toString("hex"),
        });
        expect(Number.isNaN(Date.parse(initialReceipt.deployedAt))).toBe(false);

        // Simulate post-finalization on-chain state: ProgramData upgrade
        // authority is None and the slot/dataLen have advanced.
        programDataState = { authority: null, slot: 456790, dataLen: 99999 };

        const refreshRun = await runDeployScript(
          path.join(fixture.repoRoot, "solana", "scripts", "deploy-solana.sh"),
          ["--cluster", "mainnet-beta", "--refresh-receipt", "--rpc-url", rpc.url],
          {
            RECEIPT_PATH: fixture.receiptPath,
            SOLANA_BIN: path.join(fixture.repoRoot, "solana-cli-absent"),
            NODE_BIN: process.execPath,
          },
          fixture.repoRoot,
        );
        expect(refreshRun.code, refreshRun.stderr).toBe(0);

        const refreshedReceipt = JSON.parse(fs.readFileSync(fixture.receiptPath, "utf8"));
        expect(refreshedReceipt).toEqual({
          ...initialReceipt,
          slot: 456790,
          dataLen: 99999,
          upgradeAuthority: null,
        });

        const canonical = JSON.parse(
          fs.readFileSync(
            path.join(fixture.repoRoot, "deployments", "solana-mainnet-beta.json"),
            "utf8",
          ),
        );
        expect(canonical).toMatchObject({
          cluster: "mainnet-beta",
          programId,
          deploymentSignature: DEPLOYMENT_SIGNATURE,
          slot: 456790,
          dataLen: 99999,
          upgradeAuthority: null,
          genesisHash: MAINNET_BETA_GENESIS_HASH,
        });
        const registry = JSON.parse(
          fs.readFileSync(
            path.join(fixture.repoRoot, "web", "src", "config", "solana-deployments.json"),
            "utf8",
          ),
        );
        expect(registry["mainnet-beta"]).toEqual(canonical);
      } finally {
        await rpc.close();
      }
    },
    20_000,
  );

  it(
    "enforces cluster genesis binding and falls back to Agave lastDeploySlot when ProgramData is unavailable",
    async () => {
      const programId = PROGRAM_BY_CLUSTER["mainnet-beta"];
      const programDataAddress = deriveProgramDataAddress(programId);
      let genesisHash = DEVNET_GENESIS_HASH;
      const rpc = await startMockSolanaRpc({
        getGenesisHash: () => genesisHash,
        programId,
        programDataAddress,
        getProgramData: () => ({ present: false, authority: null, slot: 0, dataLen: 0 }),
      });
      try {
        const fixture = makeDeployFixture(programId, {
          programId,
          authority: "none",
          lastDeploySlot: 456789,
          dataLen: 98304,
          programDataAddress,
        });

        const mismatched = await runDeployScript(
          path.join(fixture.repoRoot, "solana", "scripts", "deploy-solana.sh"),
          ["--cluster", "mainnet-beta", "--final", "--rpc-url", rpc.url],
          {
            SKIP_BUILD: "true",
            SKIP_SYNC: "true",
            RECEIPT_PATH: fixture.receiptPath,
            SOLANA_BIN: fixture.solanaBin,
            KEYGEN_BIN: fixture.keygenBin,
            NODE_BIN: process.execPath,
          },
          fixture.repoRoot,
        );
        expect(mismatched.code).not.toBe(0);
        expect(mismatched.stderr).toContain(
          `mainnet-beta receipt genesisHash must equal ${MAINNET_BETA_GENESIS_HASH}`,
        );
        expect(fs.existsSync(fixture.receiptPath)).toBe(false);
        // `solana program deploy` must never run when the RPC genesis hash
        // does not match the requested cluster.
        expect(fs.existsSync(fixture.deployMarkerPath)).toBe(false);

        genesisHash = MAINNET_BETA_GENESIS_HASH;
        const fallbackRun = await runDeployScript(
          path.join(fixture.repoRoot, "solana", "scripts", "deploy-solana.sh"),
          ["--cluster", "mainnet-beta", "--final", "--rpc-url", rpc.url],
          {
            SKIP_BUILD: "true",
            SKIP_SYNC: "true",
            RECEIPT_PATH: fixture.receiptPath,
            SOLANA_BIN: fixture.solanaBin,
            KEYGEN_BIN: fixture.keygenBin,
            NODE_BIN: process.execPath,
          },
          fixture.repoRoot,
        );
        expect(fallbackRun.code, fallbackRun.stderr).toBe(0);
        expect(fs.existsSync(fixture.deployMarkerPath)).toBe(true);
        const receipt = JSON.parse(fs.readFileSync(fixture.receiptPath, "utf8"));
        expect(receipt).toMatchObject({
          cluster: "mainnet-beta",
          programId,
          slot: 456789,
          dataLen: 98304,
          upgradeAuthority: null,
          genesisHash: MAINNET_BETA_GENESIS_HASH,
        });
      } finally {
        await rpc.close();
      }
    },
    20_000,
  );

  it(
    "requests confirmed commitment with retry and redacts RPC credentials in deploy-solana.sh logs",
    async () => {
      const programId = PROGRAM_BY_CLUSTER["mainnet-beta"];
      const programDataAddress = deriveProgramDataAddress(programId);
      let genesisHash = DEVNET_GENESIS_HASH;
      const rpc = await startMockSolanaRpc({
        getGenesisHash: () => genesisHash,
        programId,
        programDataAddress,
        getProgramData: () => ({ authority: null, slot: 456789, dataLen: 98304 }),
        programAccountUnavailableReads: 1,
      });
      try {
        const fixture = makeDeployFixture(programId, {
          programId,
          authority: "none",
          lastDeploySlot: 456789,
          dataLen: 98304,
          programDataAddress,
        });
        const secretRpcUrl = `${rpc.url}?api-key=SECRET`;

        const mismatched = await runDeployScript(
          path.join(fixture.repoRoot, "solana", "scripts", "deploy-solana.sh"),
          ["--cluster", "mainnet-beta", "--final", "--rpc-url", secretRpcUrl],
          {
            SKIP_BUILD: "true",
            SKIP_SYNC: "true",
            RECEIPT_PATH: fixture.receiptPath,
            SOLANA_BIN: fixture.solanaBin,
            KEYGEN_BIN: fixture.keygenBin,
            NODE_BIN: process.execPath,
          },
          fixture.repoRoot,
        );
        expect(mismatched.code).not.toBe(0);
        expect(mismatched.stderr).toContain(
          `mainnet-beta receipt genesisHash must equal ${MAINNET_BETA_GENESIS_HASH}`,
        );
        expect(mismatched.stderr).not.toContain("SECRET");
        expect(mismatched.stderr).not.toContain("api-key");
        expect(mismatched.stderr).toContain(rpc.url);
        expect(fs.existsSync(fixture.deployMarkerPath)).toBe(false);

        genesisHash = MAINNET_BETA_GENESIS_HASH;
        const deployed = await runDeployScript(
          path.join(fixture.repoRoot, "solana", "scripts", "deploy-solana.sh"),
          ["--cluster", "mainnet-beta", "--final", "--rpc-url", secretRpcUrl],
          {
            SKIP_BUILD: "true",
            SKIP_SYNC: "true",
            RECEIPT_PATH: fixture.receiptPath,
            SOLANA_BIN: fixture.solanaBin,
            KEYGEN_BIN: fixture.keygenBin,
            NODE_BIN: process.execPath,
          },
          fixture.repoRoot,
        );
        expect(deployed.code, deployed.stderr).toBe(0);
        expect(deployed.stdout).toContain(
          `deploy-solana: deployed programId=${programId} signature=${DEPLOYMENT_SIGNATURE}`,
        );
        const combinedLogs = `${deployed.stdout}\n${deployed.stderr}`;
        expect(combinedLogs).not.toContain("SECRET");
        expect(combinedLogs).not.toContain("api-key");
        expect(combinedLogs).toContain(rpc.url);

        const accountRequests = rpc.requests.filter(
          (request) => request.method === "getAccountInfo",
        );
        expect(
          accountRequests.filter((request) => request.params[0] === programId).length,
        ).toBeGreaterThanOrEqual(2);
        expect(accountRequests.some((request) => request.params[0] === programDataAddress)).toBe(
          true,
        );
        for (const request of accountRequests) {
          expect(request.params[1]).toEqual({
            encoding: "base64",
            commitment: "confirmed",
          });
        }
        expect(fs.existsSync(fixture.receiptPath)).toBe(true);
      } finally {
        await rpc.close();
      }
    },
    20_000,
  );

  it(
    "bootstraps a missing receipt with --refresh-receipt --program-id --deployment-signature --so",
    async () => {
      const programId = PROGRAM_BY_CLUSTER["mainnet-beta"];
      const programDataAddress = deriveProgramDataAddress(programId);
      const rpc = await startMockSolanaRpc({
        getGenesisHash: () => MAINNET_BETA_GENESIS_HASH,
        programId,
        programDataAddress,
        getProgramData: () => ({ authority: null, slot: 456790, dataLen: 99999 }),
      });
      try {
        const fixture = makeDeployFixture(programId, {
          programId,
          authority: "none",
          lastDeploySlot: 456790,
          dataLen: 99999,
          programDataAddress,
        });
        const soPath = path.join(
          fixture.repoRoot,
          "solana",
          "target",
          "deploy",
          "openbet_solana.so",
        );
        expect(fs.existsSync(fixture.receiptPath)).toBe(false);

        const before = Date.now();
        const run = await runDeployScript(
          path.join(fixture.repoRoot, "solana", "scripts", "deploy-solana.sh"),
          [
            "--cluster",
            "mainnet-beta",
            "--refresh-receipt",
            "--program-id",
            programId,
            "--deployment-signature",
            DEPLOYMENT_SIGNATURE,
            "--so",
            soPath,
            "--rpc-url",
            `${rpc.url}?api-key=SECRET`,
          ],
          {
            SKIP_SYNC: "true",
            RECEIPT_PATH: fixture.receiptPath,
            SOLANA_BIN: path.join(fixture.repoRoot, "solana-cli-absent"),
            NODE_BIN: process.execPath,
          },
          fixture.repoRoot,
        );
        expect(run.code, run.stderr).toBe(0);
        expect(`${run.stdout}\n${run.stderr}`).not.toContain("SECRET");
        const receipt = JSON.parse(fs.readFileSync(fixture.receiptPath, "utf8"));
        expect(receipt).toMatchObject({
          cluster: "mainnet-beta",
          programId,
          deploymentSignature: DEPLOYMENT_SIGNATURE,
          slot: 456790,
          executable: true,
          dataLen: 99999,
          upgradeAuthority: null,
          genesisHash: MAINNET_BETA_GENESIS_HASH,
          binarySha256: Buffer.from(sha256(fixture.soBytes)).toString("hex"),
        });
        const deployedAt = Date.parse(receipt.deployedAt);
        expect(Number.isNaN(deployedAt)).toBe(false);
        expect(deployedAt).toBeGreaterThanOrEqual(before - 1000);
        expect(deployedAt).toBeLessThanOrEqual(Date.now() + 1000);
      } finally {
        await rpc.close();
      }
    },
    20_000,
  );

  it("rejects a cluster flag that disagrees with the receipt", () => {
    const repoRoot = makeTempRepo();
    const receiptPath = writeReceiptFile(repoRoot, "devnet", makeReceipt("devnet"));
    expect(() =>
      syncSolanaDeployment({ repoRoot, receiptPath, cluster: "mainnet-beta" }),
    ).toThrow(/Cluster mismatch/);
    expect(fs.existsSync(path.join(repoRoot, "deployments", "solana-devnet.json"))).toBe(false);
  });
});
