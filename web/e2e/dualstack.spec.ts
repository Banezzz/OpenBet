import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { ed25519 } from "@noble/curves/ed25519";
import { expect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";
import {
  createPublicClient,
  createWalletClient,
  defineChain,
  http as viemHttp,
  keccak256,
  parseAbi,
  stringToBytes,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";

import { createCompanionServer } from "../scripts/companion-server.mjs";
import { OpenBetOrderABI } from "../src/abi/OpenBetOrder";
import { encodeBase58 } from "../src/solana/base58";
import { decodeOrderAccount } from "../src/solana/codecs";
import {
  deriveAssociatedTokenAddress,
  deriveBetVaultPda,
  deriveOptimisticStatePda,
  deriveOptimisticTallyPda,
  deriveOptimisticVaultPda,
  deriveOrderFillPda,
  deriveOrderVaultPda,
} from "../src/solana/pda";
import { WSOL_MINT } from "../src/solana/wsol";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(WEB_ROOT, "..");

const ANVIL_MAKER_PK: Hex =
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const ANVIL_TAKER_PK: Hex =
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const ANVIL_ARBITER_PK: Hex =
  "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a";

const ANVIL_MAKER_ADDR = privateKeyToAccount(ANVIL_MAKER_PK).address;
const ANVIL_ARBITER_ADDR = privateKeyToAccount(ANVIL_ARBITER_PK).address;

interface SolanaTestKeypair {
  readonly seed: Uint8Array;
  readonly publicKeyBytes: Uint8Array;
  readonly pubkey: string;
}

function makeDeterministicSolanaKeypair(byteFill: number): SolanaTestKeypair {
  const seed = new Uint8Array(32).fill(byteFill);
  const publicKeyBytes = ed25519.getPublicKey(seed);
  return {
    seed,
    publicKeyBytes,
    pubkey: encodeBase58(publicKeyBytes),
  };
}

const SOL_MAKER = makeDeterministicSolanaKeypair(0x21);
const SOL_TAKER = makeDeterministicSolanaKeypair(0x22);
const SOL_ARBITER = makeDeterministicSolanaKeypair(0x23);

const ERC20_BALANCE_ABI = parseAbi(["function balanceOf(address account) view returns (uint256)"]);

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("failed to allocate ephemeral port")));
        return;
      }
      const { port } = address;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function allocateDynamicPortBlock(width = 32): Promise<number> {
  // Reserve an ephemeral port far from busy services and verify a contiguous block.
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const base = 34_000 + Math.floor(Math.random() * 20_000);
    const probes: net.Server[] = [];
    let ok = true;
    for (let offset = 0; offset < width; offset += 1) {
      const srv = net.createServer();
      try {
        await new Promise<void>((resolve, reject) => {
          srv.once("error", reject);
          srv.listen(base + offset, "127.0.0.1", () => resolve());
        });
        probes.push(srv);
      } catch {
        ok = false;
        break;
      }
    }
    await Promise.all(
      probes.map(
        (srv) =>
          new Promise<void>((resolve) => {
            srv.close(() => resolve());
          }),
      ),
    );
    if (ok) return base;
  }
  throw new Error("unable to find a free contiguous port block for solana-test-validator");
}

async function waitForJsonRpc(
  url: string,
  method: string,
  params: unknown[],
  timeoutMs = 45_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError = "timeout";
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      if (response.ok) {
        const parsed = (await response.json()) as { result?: unknown; error?: unknown };
        if (parsed && parsed.error === undefined && parsed.result !== undefined) {
          return;
        }
        lastError = JSON.stringify(parsed);
      } else {
        lastError = `HTTP ${response.status}`;
      }
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 350));
  }
  throw new Error(`Timed out waiting for ${method} on ${url}: ${lastError}`);
}

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

function startStaticOutServer(staticRoot: string): Promise<{
  server: http.Server;
  baseUrl: string;
}> {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      try {
        const rawUrl = new URL(req.url ?? "/", "http://127.0.0.1");
        const decodedPath = decodeURIComponent(rawUrl.pathname);
        const normalized = path.posix.normalize(decodedPath);
        const rel = normalized.replace(/^\/+/, "");
        let candidate = path.resolve(staticRoot, rel);
        if (!candidate.startsWith(staticRoot)) {
          res.writeHead(403).end("Forbidden");
          return;
        }
        if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
          candidate = path.join(candidate, "index.html");
        } else if (!fs.existsSync(candidate) && fs.existsSync(`${candidate}.html`)) {
          candidate = `${candidate}.html`;
        } else if (!fs.existsSync(candidate)) {
          candidate = path.join(staticRoot, "index.html");
        }
        const ext = path.extname(candidate).toLowerCase();
        res.writeHead(200, {
          "Content-Type": MIME_BY_EXT[ext] ?? "application/octet-stream",
          "Cache-Control": "no-store",
        });
        fs.createReadStream(candidate).pipe(res);
      } catch {
        res.writeHead(500).end("Internal Server Error");
      }
    });
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("failed to bind static server"));
        return;
      }
      resolve({ server, baseUrl: `http://127.0.0.1:${address.port}` });
    });
  });
}

function formatDateTimeLocal(epochSeconds: number): string {
  const date = new Date(epochSeconds * 1000);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}`;
}

function formatDateTimeLocalWithSeconds(epochSeconds: number): string {
  const date = new Date(epochSeconds * 1000);
  const pad = (value: number) => String(value).padStart(2, "0");
  const base = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}`;
  const seconds = date.getSeconds();
  // Chromium normalizes datetime-local values with zero seconds by stripping ":00",
  // which makes Playwright's locator.fill() throw "Malformed value" when passed ":00".
  return seconds === 0 ? base : `${base}:${pad(seconds)}`;
}

const SYSVAR_CLOCK_ID = "SysvarC1ock11111111111111111111111111111111";

async function readSolanaClockUnixTimestamp(solanaRpcUrl: string): Promise<number> {
  const result = await solanaRpcCall<{ value?: { data?: [string, string] } | null }>(
    solanaRpcUrl,
    "getAccountInfo",
    [SYSVAR_CLOCK_ID, { encoding: "base64", commitment: "confirmed" }],
  );
  const encoded = result?.value?.data?.[0];
  if (!encoded) {
    throw new Error("Solana Clock sysvar account is unavailable");
  }
  const raw = Buffer.from(encoded, "base64");
  return Number(raw.readBigInt64LE(32));
}

async function fetchSolanaOrderAccount(solanaRpcUrl: string, orderPda: string) {
  const result = await solanaRpcCall<{ value?: { data?: [string, string] } | null }>(
    solanaRpcUrl,
    "getAccountInfo",
    [orderPda, { encoding: "base64", commitment: "confirmed" }],
  );
  const encoded = result?.value?.data?.[0];
  if (!encoded) return null;
  const raw = Buffer.from(encoded, "base64");
  if (raw.length === 9 && raw.subarray(0, 8).toString("utf8") === "OBCLOSED") {
    return null;
  }
  return decodeOrderAccount(new Uint8Array(raw));
}

async function solanaRpcCall<T = unknown>(
  rpcUrl: string,
  method: string,
  params: unknown[] = [],
): Promise<T> {
  const response = await fetch(rpcUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const parsed = (await response.json()) as {
    result?: T;
    error?: { code?: number; message?: string };
  };
  if (parsed.error) {
    throw new Error(`Solana RPC ${method} failed: ${parsed.error.message ?? "unknown"}`);
  }
  return parsed.result as T;
}

async function airdropAndConfirm(
  solanaRpcUrl: string,
  pubkey: string,
  lamports: bigint,
): Promise<void> {
  const sig = await solanaRpcCall<string>(solanaRpcUrl, "requestAirdrop", [
    pubkey,
    Number(lamports),
  ]);
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const statuses = await solanaRpcCall<{
      value?: Array<{ confirmationStatus?: string; err?: unknown } | null>;
    }>(solanaRpcUrl, "getSignatureStatuses", [[sig], { searchTransactionHistory: true }]);
    const entry = statuses?.value?.[0];
    if (entry?.err) {
      throw new Error(`Airdrop to ${pubkey} failed: ${JSON.stringify(entry.err)}`);
    }
    if (
      entry &&
      (entry.confirmationStatus === "confirmed" || entry.confirmationStatus === "finalized")
    ) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Timed out confirming airdrop ${sig} for ${pubkey}`);
}

interface E2eHarness {
  readonly tmpDir: string;
  readonly anvilProc: ChildProcess;
  readonly solanaProc: ChildProcess;
  readonly anvilRpcUrl: string;
  readonly solanaRpcUrl: string;
  readonly companionUrl: string;
  readonly webBaseUrl: string;
  readonly staticServer: http.Server;
  readonly companion: ReturnType<typeof createCompanionServer>;
  readonly evmContracts: {
    readonly core: Address;
    readonly pool: Address;
    readonly order: Address;
    readonly nativeRouter: Address;
    readonly socialMultisigResolver: Address;
    readonly chainlinkPriceResolver: Address;
    readonly optimisticBondResolver: Address;
  };
  readonly evmMocks: {
    readonly usdc: Address;
    readonly weth: Address;
    readonly weth9: Address;
  };
  readonly solanaProgramId: string;
}

let harness: E2eHarness | null = null;

async function openDualStackContext(
  browser: Browser,
  options: {
    readonly evmPrivateKey: Hex;
    readonly solanaWallet: SolanaTestKeypair;
    readonly anvilRpcUrl: string;
  },
): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext();
  const evmAccount = privateKeyToAccount(options.evmPrivateKey);
  const anvilChain = defineChain({
    id: 31337,
    name: "Anvil",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [options.anvilRpcUrl] } },
  });
  const publicClient = createPublicClient({
    chain: anvilChain,
    transport: viemHttp(options.anvilRpcUrl),
  });
  const walletClient = createWalletClient({
    account: evmAccount,
    chain: anvilChain,
    transport: viemHttp(options.anvilRpcUrl),
  });

  let batchSeq = 0;
  const batchStatuses = new Map<string, { status: number; receipts: unknown[]; polls: number }>();

  await context.exposeFunction(
    "__e2eEvmRequest",
    async (req: { method: string; params?: unknown[] }) => {
      const method = req?.method;
      const params = Array.isArray(req?.params) ? req.params : [];

      if (method === "eth_requestAccounts" || method === "eth_accounts") {
        return [evmAccount.address];
      }
      if (method === "eth_chainId") {
        return "0x7a69";
      }
      if (method === "net_version") {
        return "31337";
      }
      if (method === "wallet_switchEthereumChain") {
        return null;
      }
      if (method === "wallet_requestPermissions") {
        return [{ parentCapability: "eth_accounts" }];
      }
      if (method === "wallet_getCapabilities") {
        return {
          "0x7a69": {
            atomic: { status: "supported" },
            atomicBatch: { supported: true },
          },
        };
      }
      if (method === "wallet_sendCalls") {
        const bundle = (params[0] ?? {}) as {
          calls?: Array<{ to: Address; data?: Hex; value?: Hex }>;
        };
        const calls = Array.isArray(bundle.calls) ? bundle.calls : [];
        const snapRes = await fetch(options.anvilRpcUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "evm_snapshot", params: [] }),
        });
        const snapJson = (await snapRes.json()) as { result?: string };
        const snapshotId = snapJson.result;
        const receipts: unknown[] = [];
        try {
          for (const call of calls) {
            const hash = await walletClient.sendTransaction({
              account: evmAccount,
              to: call.to,
              data: call.data ?? "0x",
              ...(call.value !== undefined ? { value: BigInt(call.value) } : {}),
            });
            const receipt = await publicClient.waitForTransactionReceipt({ hash });
            if (receipt.status !== "success") {
              throw new Error(`EIP-5792 sub-call reverted: ${hash}`);
            }
            receipts.push({
              transactionHash: receipt.transactionHash,
              blockHash: receipt.blockHash,
              blockNumber: `0x${receipt.blockNumber.toString(16)}`,
              status: "0x1",
              logs: receipt.logs,
            });
          }
        } catch (error) {
          if (snapshotId) {
            await fetch(options.anvilRpcUrl, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: 2,
                method: "evm_revert",
                params: [snapshotId],
              }),
            }).catch(() => {});
          }
          throw error;
        }
        batchSeq += 1;
        const batchId = `0x${batchSeq.toString(16).padStart(64, "0")}`;
        batchStatuses.set(batchId, { status: 200, receipts, polls: 0 });
        return { id: batchId };
      }
      if (method === "wallet_getCallsStatus") {
        const id = String(params[0] ?? "");
        const entry = batchStatuses.get(id);
        if (!entry) {
          return { status: 400, receipts: [] };
        }
        entry.polls += 1;
        if (entry.polls === 1) {
          return { status: 100, receipts: [] };
        }
        return { status: entry.status, receipts: entry.receipts };
      }
      if (method === "eth_sendTransaction") {
        const tx = (params[0] ?? {}) as {
          to?: Address;
          data?: Hex;
          value?: Hex | string;
          gas?: Hex | string;
        };
        const hash = await walletClient.sendTransaction({
          account: evmAccount,
          to: tx.to,
          data: tx.data ?? "0x",
          ...(tx.value !== undefined ? { value: BigInt(tx.value) } : {}),
          ...(tx.gas !== undefined ? { gas: BigInt(tx.gas) } : {}),
        });
        return hash;
      }
      if (method === "eth_signTypedData_v4") {
        const rawTyped = typeof params[1] === "string" ? JSON.parse(params[1]) : params[1];
        const typed = rawTyped as {
          domain: Record<string, unknown>;
          types: Record<string, Array<{ name: string; type: string }>>;
          primaryType: string;
          message: Record<string, unknown>;
        };
        const typesCopy = { ...typed.types };
        delete typesCopy.EIP712Domain;
        return evmAccount.signTypedData({
          domain: typed.domain,
          types: typesCopy,
          primaryType: typed.primaryType,
          message: typed.message,
        });
      }
      if (method === "personal_sign") {
        const msg = String(params[0] ?? "0x");
        return evmAccount.signMessage({
          message: msg.startsWith("0x") ? { raw: msg as Hex } : msg,
        });
      }

      const rpcRes = await fetch(options.anvilRpcUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      const rpcJson = (await rpcRes.json()) as {
        result?: unknown;
        error?: { code?: number; message?: string; data?: unknown };
      };
      if (rpcJson.error) {
        const err = new Error(rpcJson.error.message ?? "RPC error") as Error & {
          code?: number;
          data?: unknown;
        };
        err.code = rpcJson.error.code;
        err.data = rpcJson.error.data;
        throw err;
      }
      return rpcJson.result;
    },
  );

  await context.exposeFunction("__e2eSolSignMsg", async (messageBytes: number[]) => {
    const sig = ed25519.sign(Uint8Array.from(messageBytes), options.solanaWallet.seed);
    return Array.from(sig);
  });

  await context.exposeFunction("__e2eSolSignTx", async (packetBytes: number[]) => {
    const packet = Uint8Array.from(packetBytes);
    const sigCount = packet[0];
    if (sigCount !== 1) {
      throw new Error(`Expected 1-signature legacy packet, got sigCount=${sigCount}`);
    }
    const messageBytes = packet.subarray(1 + 64);
    const signature = ed25519.sign(messageBytes, options.solanaWallet.seed);
    const signed = new Uint8Array(1 + 64 + messageBytes.length);
    signed[0] = 1;
    signed.set(signature, 1);
    signed.set(messageBytes, 65);
    return Array.from(signed);
  });

  await context.addInitScript(
    ({ solPubkey }) => {
      try {
        if (!window.localStorage.getItem("openbet.locale")) {
          window.localStorage.setItem("openbet.locale", "en");
        }
      } catch {
        // Ignore storage errors.
      }

      const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
      const win = window as unknown as {
        __e2eEvmRequest: (args: { method: string; params?: unknown[] }) => Promise<unknown>;
        __e2eSolSignMsg: (bytes: number[]) => Promise<number[]>;
        __e2eSolSignTx: (bytes: number[]) => Promise<number[]>;
        ethereum?: unknown;
        solana?: unknown;
      };

      win.ethereum = {
        isMetaMask: true,
        request: (args: { method: string; params?: unknown[] }) => win.__e2eEvmRequest(args),
        on: (event: string, fn: (...args: unknown[]) => void) => {
          const set = listeners.get(event) ?? new Set();
          set.add(fn);
          listeners.set(event, set);
        },
        removeListener: (event: string, fn: (...args: unknown[]) => void) => {
          listeners.get(event)?.delete(fn);
        },
      };

      const pubkeyObj = {
        toBase58: () => solPubkey,
        toString: () => solPubkey,
      };
      win.solana = {
        isConnected: true,
        publicKey: pubkeyObj,
        connect: async () => ({ publicKey: pubkeyObj }),
        disconnect: async () => {},
        signMessage: async (message: Uint8Array) => {
          const sigArr = await win.__e2eSolSignMsg(Array.from(message));
          return {
            signature: new Uint8Array(sigArr),
            publicKey: pubkeyObj,
          };
        },
        signTransaction: async (tx: { serialize: () => Uint8Array }) => {
          const raw = tx.serialize();
          const signedArr = await win.__e2eSolSignTx(Array.from(raw));
          const signedBytes = new Uint8Array(signedArr);
          return {
            version: "legacy",
            signatures: [signedBytes.slice(1, 65)],
            serialize: () => signedBytes,
          };
        },
      };
    },
    { solPubkey: options.solanaWallet.pubkey },
  );

  const page = await context.newPage();
  page.on("pageerror", (err) => {
    console.error(`[browser pageerror] ${err.message}`);
  });
  page.on("console", (msg) => {
    if (msg.type() === "error") {
      console.error(`[browser console.error] ${msg.text()}`);
    }
  });
  page.on("requestfailed", (req) => {
    const errText = req.failure()?.errorText ?? "unknown";
    if (!errText.includes("ERR_ABORTED")) {
      console.error(`[browser requestfailed] ${req.method()} ${req.url()} -> ${errText}`);
    }
  });
  return { context, page };
}

function fieldControl(page: Page, labelText: string) {
  const escaped = labelText.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return page
    .locator("label")
    .filter({ hasText: new RegExp(`^\\s*${escaped}\\s*$`, "i") })
    .first()
    .locator("..")
    .locator("input, select, textarea")
    .first();
}

test.describe("OpenBet v1.1 Dual-Stack Real-Browser E2E", () => {
  test.beforeAll(async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "openbet-e2e-"));
    const evmRegistryPath = path.join(WEB_ROOT, "src/config/deployments.json");
    const solRegistryPath = path.join(WEB_ROOT, "src/config/solana-deployments.json");
    const origEvmRegistry = fs.readFileSync(evmRegistryPath);
    const origSolRegistry = fs.readFileSync(solRegistryPath);

    let anvilProc: ChildProcess | null = null;
    let solanaProc: ChildProcess | null = null;
    let companion: ReturnType<typeof createCompanionServer> | null = null;
    let staticServer: http.Server | null = null;

    try {
      const anvilPort = await getFreePort();
      const anvilRpcUrl = `http://127.0.0.1:${anvilPort}`;
      anvilProc = spawn(
        "anvil",
        ["--host", "127.0.0.1", "--port", String(anvilPort), "--chain-id", "31337", "--silent"],
        { cwd: REPO_ROOT, stdio: "ignore" },
      );

      const solPort = await getFreePort();
      const faucetPort = await getFreePort();
      const dynBase = await allocateDynamicPortBlock(32);
      const solanaRpcUrl = `http://127.0.0.1:${solPort}`;
      const ledgerDir = path.join(tmpDir, "solana-ledger");
      solanaProc = spawn(
        "solana-test-validator",
        [
          "--ledger",
          ledgerDir,
          "--bind-address",
          "127.0.0.1",
          "--rpc-port",
          String(solPort),
          "--faucet-port",
          String(faucetPort),
          "--dynamic-port-range",
          `${dynBase}-${dynBase + 31}`,
          "--reset",
          "--quiet",
        ],
        { cwd: REPO_ROOT, stdio: "ignore" },
      );

      await Promise.all([
        waitForJsonRpc(anvilRpcUrl, "eth_chainId", []),
        waitForJsonRpc(solanaRpcUrl, "getHealth", []),
      ]);

      const soPath = path.join(REPO_ROOT, "solana/target/deploy/openbet_solana.so");
      if (!fs.existsSync(soPath)) {
        execFileSync(
          "cargo",
          [
            "build-sbf",
            "--manifest-path",
            "solana/programs/openbet-solana/Cargo.toml",
            "--no-default-features",
            "--",
            "--locked",
          ],
          { cwd: REPO_ROOT, stdio: "inherit" },
        );
      }

      const solanaHome = path.join(tmpDir, "solana-home");
      const deployerKeypairPath = path.join(solanaHome, ".config/solana/id.json");
      fs.mkdirSync(path.dirname(deployerKeypairPath), { recursive: true });
      execFileSync(
        "solana-keygen",
        ["new", "--no-bip39-passphrase", "--silent", "--outfile", deployerKeypairPath],
        { cwd: REPO_ROOT, stdio: "inherit" },
      );
      const deployerPubkey = execFileSync("solana-keygen", ["pubkey", deployerKeypairPath], {
        cwd: REPO_ROOT,
        encoding: "utf8",
      }).trim();

      await Promise.all([
        airdropAndConfirm(solanaRpcUrl, deployerPubkey, 100_000_000_000n),
        airdropAndConfirm(solanaRpcUrl, SOL_MAKER.pubkey, 25_000_000_000n),
        airdropAndConfirm(solanaRpcUrl, SOL_TAKER.pubkey, 25_000_000_000n),
        airdropAndConfirm(solanaRpcUrl, SOL_ARBITER.pubkey, 25_000_000_000n),
      ]);

      const backupDir = path.join(tmpDir, "workspace-backups");
      fs.mkdirSync(backupDir, { recursive: true });
      const snapshotPath = (targetPath: string, name: string) => {
        const existed = fs.existsSync(targetPath);
        const backupPath = path.join(backupDir, name);
        if (existed) {
          fs.cpSync(targetPath, backupPath, { recursive: true });
        }
        return () => {
          fs.rmSync(targetPath, { recursive: true, force: true });
          if (existed) {
            fs.mkdirSync(path.dirname(targetPath), { recursive: true });
            fs.cpSync(backupPath, targetPath, { recursive: true });
          }
        };
      };
      const deploymentsDirExisted = fs.existsSync(path.join(REPO_ROOT, "deployments"));
      const broadcastRootExisted = fs.existsSync(path.join(REPO_ROOT, "broadcast"));
      const broadcastScriptDir = path.join(REPO_ROOT, "broadcast/DeployLocalDev.s.sol");
      const broadcastScriptExisted = fs.existsSync(broadcastScriptDir);
      const restoreSnapshots = [
        snapshotPath(path.join(REPO_ROOT, "deployments/31337.json"), "deployments-31337.json"),
        snapshotPath(
          path.join(REPO_ROOT, "deployments/solana-localnet.json"),
          "deployments-solana-localnet.json",
        ),
        snapshotPath(path.join(broadcastScriptDir, "31337"), "broadcast-31337"),
        snapshotPath(path.join(WEB_ROOT, ".next"), "web-next"),
        snapshotPath(path.join(WEB_ROOT, "out"), "web-out"),
      ];

      let evmManifest: {
        contracts: E2eHarness["evmContracts"];
        samples: E2eHarness["evmMocks"];
      };
      let solManifest: { programId: string };
      const staticOutDir = path.join(tmpDir, "static-out");

      try {
        execFileSync(
          "forge",
          [
            "script",
            "script/DeployLocalDev.s.sol:DeployLocalDev",
            "--rpc-url",
            anvilRpcUrl,
            "--private-key",
            ANVIL_MAKER_PK,
            "--broadcast",
          ],
          { cwd: REPO_ROOT, stdio: "inherit" },
        );
        execFileSync("node", ["web/scripts/sync-deployment.mjs", "--chain", "31337"], {
          cwd: REPO_ROOT,
          stdio: "inherit",
        });

        const programKeypairPath = path.join(tmpDir, "openbet-localnet-keypair.json");
        const receiptPath = path.join(tmpDir, "receipt-localnet.json");
        execFileSync(
          "bash",
          [
            "solana/scripts/deploy-solana.sh",
            "--cluster",
            "localnet",
            "--rpc-url",
            solanaRpcUrl,
            "--program-keypair",
            programKeypairPath,
            "--so",
            soPath,
          ],
          {
            cwd: REPO_ROOT,
            stdio: "inherit",
            env: {
              ...process.env,
              HOME: solanaHome,
              SKIP_BUILD: "true",
              DEPLOY_USE_RPC: "true",
              RECEIPT_PATH: receiptPath,
            },
          },
        );

        evmManifest = JSON.parse(
          fs.readFileSync(path.join(REPO_ROOT, "deployments/31337.json"), "utf8"),
        );
        solManifest = JSON.parse(
          fs.readFileSync(path.join(REPO_ROOT, "deployments/solana-localnet.json"), "utf8"),
        );

        companion = createCompanionServer({
          port: 0,
          host: "127.0.0.1",
          dbPath: path.join(tmpDir, "companion.sqlite"),
          pollMs: 0,
          writeRateLimit: 2_000,
          evmRpc: { "31337": anvilRpcUrl },
          evmDeployment: [evmManifest],
          solanaRpc: { localnet: solanaRpcUrl },
          solanaProgram: { localnet: solManifest.programId },
        });
        const companionPort = await companion.start();
        const companionUrl = `http://127.0.0.1:${companionPort}`;

        execFileSync("npm", ["run", "build"], {
          cwd: WEB_ROOT,
          stdio: "inherit",
          env: {
            ...process.env,
            NEXT_PUBLIC_RPC_URL_31337: anvilRpcUrl,
            NEXT_PUBLIC_OPENBET_SOLANA_CLUSTER: "localnet",
            NEXT_PUBLIC_SOLANA_RPC_URL_LOCALNET: solanaRpcUrl,
            NEXT_PUBLIC_OPENBET_COMPANION_URL: companionUrl,
          },
        });

        fs.cpSync(path.join(WEB_ROOT, "out"), staticOutDir, { recursive: true });

        const started = await startStaticOutServer(staticOutDir);
        staticServer = started.server;

        harness = {
          tmpDir,
          anvilProc,
          solanaProc,
          anvilRpcUrl,
          solanaRpcUrl,
          companionUrl,
          webBaseUrl: started.baseUrl,
          staticServer,
          companion,
          evmContracts: evmManifest.contracts,
          evmMocks: evmManifest.samples,
          solanaProgramId: solManifest.programId,
        };
      } finally {
        // Restore tracked deployment registries and any pre-existing developer artifacts
        // without deleting broadcast/build outputs from other chains or prior runs.
        fs.writeFileSync(evmRegistryPath, origEvmRegistry);
        fs.writeFileSync(solRegistryPath, origSolRegistry);
        for (const restore of restoreSnapshots) {
          restore();
        }
        if (!broadcastScriptExisted && fs.existsSync(broadcastScriptDir)) {
          if (fs.readdirSync(broadcastScriptDir).length === 0) {
            fs.rmdirSync(broadcastScriptDir);
          }
        }
        const broadcastRoot = path.join(REPO_ROOT, "broadcast");
        if (!broadcastRootExisted && fs.existsSync(broadcastRoot)) {
          if (fs.readdirSync(broadcastRoot).length === 0) {
            fs.rmdirSync(broadcastRoot);
          }
        }
        const deploymentsRoot = path.join(REPO_ROOT, "deployments");
        if (!deploymentsDirExisted && fs.existsSync(deploymentsRoot)) {
          if (fs.readdirSync(deploymentsRoot).length === 0) {
            fs.rmdirSync(deploymentsRoot);
          }
        }
      }
    } catch (error) {
      if (staticServer) staticServer.close();
      if (companion) await companion.stop().catch(() => {});
      if (anvilProc) anvilProc.kill("SIGTERM");
      if (solanaProc) solanaProc.kill("SIGTERM");
      fs.rmSync(tmpDir, { recursive: true, force: true });
      throw error;
    }
  });

  test.afterAll(async () => {
    if (!harness) return;
    await new Promise<void>((resolve) => {
      harness!.staticServer.close(() => resolve());
    });
    await harness.companion.stop().catch(() => {});
    harness.anvilProc.kill("SIGTERM");
    harness.solanaProc.kill("SIGTERM");
    fs.rmSync(harness.tmpDir, { recursive: true, force: true });
    harness = null;
  });

  test("EVM v1.1: WETH9 EIP-5792 atomic batch, bare-URL Companion & offline-cache terms recovery, OptimisticBond lifecycle, slippage preview, and Indexer Portfolio", async ({
    browser,
  }) => {
    expect(harness).not.toBeNull();
    const h = harness!;
    const anvilClient = createPublicClient({
      transport: viemHttp(h.anvilRpcUrl),
    });

    const maker = await openDualStackContext(browser, {
      evmPrivateKey: ANVIL_MAKER_PK,
      solanaWallet: SOL_MAKER,
      anvilRpcUrl: h.anvilRpcUrl,
    });
    const taker = await openDualStackContext(browser, {
      evmPrivateKey: ANVIL_TAKER_PK,
      solanaWallet: SOL_TAKER,
      anvilRpcUrl: h.anvilRpcUrl,
    });

    try {
      // 1. Maker connects EIP-5792 wallet and creates a WETH9 1v1 Core bet funded from native ETH.
      await maker.page.goto(`${h.webBaseUrl}/?view=core`);
      await maker.page.getByRole("banner").getByRole("button", { name: "Connect wallet" }).click();
      await maker.page.getByRole("banner").getByRole("button", { name: /Injected/i }).click();
      await expect(maker.page.getByRole("banner")).toContainText("Foundry");

      // Confirm Maker starts with 0 WETH9 ERC-20 balance (proving deficit deposit() in batch).
      const initialWeth9 = await anvilClient.readContract({
        address: h.evmMocks.weth9,
        abi: ERC20_BALANCE_ABI,
        functionName: "balanceOf",
        args: [ANVIL_MAKER_ADDR],
      });
      expect(initialWeth9).toBe(0n);

      // Verify unlisted ERC-20 token (mWETH) is blocked by the {ETH/WETH9, USDC, USDT} allowlist.
      await fieldControl(maker.page, "Token").fill(h.evmMocks.weth);
      await expect(
        maker.page.getByText(
          "Unsupported collateral token: OpenBet on EVM only accepts ETH (WETH9), USDC, and USDT.",
        ),
      ).toBeVisible();

      await maker.page.getByRole("button", { name: /^WETH9 · 0x/ }).click();
      await maker.page.getByLabel("Use native ETH (auto-wrap to WETH9)").check();

      await fieldControl(maker.page, "Maker stake").fill("0.5");
      await fieldControl(maker.page, "Taker stake").fill("0.5");

      const block = await anvilClient.getBlock();
      const baseNow = Number(block.timestamp);
      await fieldControl(maker.page, "Accept deadline").fill(formatDateTimeLocal(baseNow + 3600));
      await fieldControl(maker.page, "Expiry").fill(formatDateTimeLocal(baseNow + 7200));
      await fieldControl(maker.page, "Resolve deadline").fill(
        formatDateTimeLocal(baseNow + 21_600),
      );

      const evmTermsTitle = "EVM v1.1 Native WETH9 Optimistic Duel";
      await fieldControl(maker.page, "Title").fill(evmTermsTitle);
      await fieldControl(maker.page, "Description (optional)").fill(
        "Settled via OptimisticBondResolver with WETH9 auto-wrap.",
      );

      await maker.page.getByRole("button", { name: /Optimistic Bond Resolver/i }).click();
      await fieldControl(maker.page, "Bond amount").fill("0.2");
      await fieldControl(maker.page, "Challenge window (seconds)").fill("3600");
      await fieldControl(maker.page, "Settlement buffer (seconds)").fill("3600");
      await maker.page.getByPlaceholder("0x...").first().fill(ANVIL_ARBITER_ADDR);
      await maker.page.getByLabel("Allow early proposals").check();

      await maker.page.getByRole("button", { name: "Create bet", exact: true }).click();
      await expect(
        maker.page.getByText(/\?chain=31337&kind=core&contract=/).first(),
      ).toBeVisible();
      await expect(maker.page.getByText("Atomic batch supported")).toBeVisible();

      // Publish terms explicitly and wait for confirmation so Companion has stored the envelope.
      const publishButtons = maker.page.getByRole("button", {
        name: "Publish terms to Companion",
      });
      await publishButtons.last().click();
      await expect(maker.page.getByText("Verified", { exact: true }).last()).toBeVisible();

      // 2. Fresh Taker browser context opens a BARE URL (no ?payload= and no ?cid=).
      const bareCoreUrl = `${h.webBaseUrl}/?chain=31337&kind=core&contract=${h.evmContracts.core}&id=1`;
      await taker.page.goto(bareCoreUrl);
      await expect(
        taker.page.getByText(
          "Terms recovered from the Companion service and re-verified locally.",
        ),
      ).toBeVisible();
      await expect(taker.page.getByText(evmTermsTitle)).toBeVisible();

      // 3. Companion-offline resilience: block /v1/terms/* and reload bare URL -> local cache recovers!
      await taker.page.route(`${h.companionUrl}/v1/terms/**`, (route) => route.abort());
      await taker.page.reload();
      await expect(
        taker.page.getByText("Terms recovered from the local verified cache."),
      ).toBeVisible();
      await expect(taker.page.getByText(evmTermsTitle)).toBeVisible();
      await taker.page.unroute(`${h.companionUrl}/v1/terms/**`);

      // 4. Taker connects wallet and accepts the bet from native ETH (0 pre-existing WETH9).
      await taker.page.getByRole("banner").getByRole("button", { name: "Connect wallet" }).click();
      await taker.page.getByRole("banner").getByRole("button", { name: /Injected/i }).click();
      await taker.page.getByLabel("Use native ETH (auto-wrap to WETH9)").check();
      await taker.page.getByRole("button", { name: "Accept bet", exact: true }).click();
      await expect(taker.page.getByText("Bet accepted. The market is now locked.")).toBeVisible();

      // 5. Maker opens detail, proposes Outcome 1 with native ETH bond, warps past challenge window, finalizes.
      await maker.page.goto(bareCoreUrl);
      await expect(maker.page.getByRole("banner")).toContainText("Foundry");
      await expect(maker.page.getByText("Optimistic Bond Resolver").first()).toBeVisible();
      await fieldControl(maker.page, "Proposed outcome").selectOption("1");
      await maker.page.getByLabel("Use native ETH (auto-wrap to WETH9)").check();
      await maker.page.getByRole("button", { name: "Propose outcome", exact: true }).click();
      await expect(maker.page.getByText("Proposed", { exact: true })).toBeVisible();

      await fetch(h.anvilRpcUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "evm_increaseTime", params: [3615] }),
      });
      await fetch(h.anvilRpcUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "evm_mine", params: [] }),
      });
      await maker.page.getByRole("banner").getByRole("button", { name: "Refresh" }).click();

      await maker.page.getByRole("button", { name: "Submit resolution", exact: true }).click();
      await expect(maker.page.getByText("Bet resolved by the resolver.")).toBeVisible();

      // 6. OptimisticBondStudio stays mounted in RESOLVED; Maker claims bond + bet payout + unwraps WETH9.
      await expect(maker.page.getByText("Optimistic Bond Resolver").first()).toBeVisible();
      const claimBondBtn = maker.page.getByRole("button", { name: "Claim bond", exact: true });
      await claimBondBtn.click();
      await expect(claimBondBtn).toBeDisabled();
      await maker.page.getByRole("button", { name: "Unwrap WETH9" }).first().click();

      await maker.page.getByRole("button", { name: "Claim", exact: true }).click();
      await expect(maker.page.getByText("Payout claimed.")).toBeVisible();

      await maker.page.getByRole("button", { name: "Unwrap WETH9" }).last().click();
      await expect
        .poll(async () =>
          anvilClient.readContract({
            address: h.evmMocks.weth9,
            abi: ERC20_BALANCE_ABI,
            functionName: "balanceOf",
            args: [ANVIL_MAKER_ADDR],
          }),
        )
        .toBe(0n);

      // 7. Create a 2-outcome Pari-Mutuel Pool and verify live slippage & zero-counter-liquidity preview.
      await maker.page.goto(`${h.webBaseUrl}/?view=pool`);
      await fieldControl(maker.page, "Outcome 1").fill("Yes");
      await fieldControl(maker.page, "Outcome 2").fill("No");
      await maker.page.getByRole("button", { name: /^mUSDC · 0x/ }).click();

      const poolBlock = await anvilClient.getBlock();
      const poolNow = Number(poolBlock.timestamp);
      await fieldControl(maker.page, "Betting close time").fill(
        formatDateTimeLocal(poolNow + 3600),
      );
      await fieldControl(maker.page, "Expiry").fill(formatDateTimeLocal(poolNow + 7200));
      await fieldControl(maker.page, "Resolve deadline").fill(
        formatDateTimeLocal(poolNow + 14_400),
      );
      await fieldControl(maker.page, "Title").fill("EVM v1.1 Slippage Preview Pool");
      await maker.page.getByPlaceholder("0x...").first().fill(ANVIL_ARBITER_ADDR);
      await maker.page.getByRole("button", { name: "Create pool", exact: true }).click();
      await expect(maker.page.getByText(/cid=bafkrei/).first()).toBeVisible();

      await maker.page.goto(
        `${h.webBaseUrl}/?chain=31337&kind=pool&contract=${h.evmContracts.pool}&id=1`,
      );
      await fieldControl(maker.page, "Stake amount").fill("25");
      await expect(maker.page.getByText("Pre-bet multiplier")).toBeVisible();
      await expect(maker.page.getByText("Post-bet multiplier")).toBeVisible();
      await expect(maker.page.getByText("Dilution impact")).toBeVisible();
      await expect(maker.page.getByText("Projected net profit")).toBeVisible();
      await expect(
        maker.page.getByText(
          "There is no counter-outcome liquidity yet; the multiplier may move sharply with your stake.",
        ),
      ).toBeVisible();

      await maker.page.getByRole("button", { name: "Place bet", exact: true }).click();
      await expect(maker.page.getByText("Stake placed in the pool.")).toBeVisible();

      // 8. Sync Companion EVM SQLite indexer and verify PortfolioDashboard renders Indexer positions.
      await h.companion.syncEvmOnce(31337);
      await maker.page.goto(`${h.webBaseUrl}/?view=portfolio`);
      await expect(maker.page.getByRole("heading", { name: "Portfolio" })).toBeVisible();
      await expect(maker.page.getByText("Indexer", { exact: true })).toBeVisible();
      await expect(maker.page.getByText("POOL #1")).toBeVisible();

      // 9. Verify 5-language switching (EN -> 简体中文 -> EN) and theme toggle (Dark -> Light).
      await maker.page.getByRole("banner").getByRole("button", { name: "Dark" }).click();
      await expect(maker.page.locator("html")).toHaveClass(/dark/);
      await maker.page.getByRole("banner").getByRole("button", { name: "Light" }).click();
      await expect(maker.page.locator("html")).not.toHaveClass(/dark/);

      const localeSelect = maker.page.getByRole("banner").locator("select").first();
      await localeSelect.selectOption("zh-CN");
      await expect(maker.page.getByRole("heading", { name: "资产组合" })).toBeVisible();
      await localeSelect.selectOption("ja");
      await expect(maker.page.getByRole("heading", { name: "ポートフォリオ" })).toBeVisible();
      await localeSelect.selectOption("en");
      await expect(maker.page.getByRole("heading", { name: "Portfolio" })).toBeVisible();
    } finally {
      await maker.context.close();
      await taker.context.close();
    }
  });

  test("Solana v1.1: Native wSOL wrap/unwrap, bare-URL terms recovery, disputed OptimisticBond (Tags 20..=26) via Companion Ticket Relay, PDA rent closure, and Solana Indexer Portfolio", async ({
    browser,
  }) => {
    expect(harness).not.toBeNull();
    const h = harness!;

    const solMaker = await openDualStackContext(browser, {
      evmPrivateKey: ANVIL_MAKER_PK,
      solanaWallet: SOL_MAKER,
      anvilRpcUrl: h.anvilRpcUrl,
    });
    const solTaker = await openDualStackContext(browser, {
      evmPrivateKey: ANVIL_TAKER_PK,
      solanaWallet: SOL_TAKER,
      anvilRpcUrl: h.anvilRpcUrl,
    });
    const solArbiter = await openDualStackContext(browser, {
      evmPrivateKey: ANVIL_ARBITER_PK,
      solanaWallet: SOL_ARBITER,
      anvilRpcUrl: h.anvilRpcUrl,
    });

    const connectSolanaBrowserWallet = async (page: Page, expectedPubkey: string) => {
      const banner = page.getByRole("banner");
      const shortPubkey = `${expectedPubkey.slice(0, 4)}…${expectedPubkey.slice(-4)}`;
      await expect(banner).toContainText("Localnet");
      await expect(banner).not.toContainText("Loading...");
      const connectBtn = banner.getByRole("button", { name: "Connect Solana wallet" });
      await expect(connectBtn.or(banner.getByText(shortPubkey))).toBeVisible();
      if ((await connectBtn.count()) > 0) {
        await connectBtn.click();
        await banner.getByRole("button", { name: /Browser Wallet/i }).click();
      }
      await expect(banner).toContainText(shortPubkey);
    };

    try {
      // 1. Maker opens Solana 1v1 Core desk, connects wallet, selects Native SOL (wSOL) + OptimisticBond.
      await solMaker.page.goto(`${h.webBaseUrl}/?family=solana&view=core`);
      await connectSolanaBrowserWallet(solMaker.page, SOL_MAKER.pubkey);
      await expect(solMaker.page.getByText(`Connected as ${SOL_MAKER.pubkey}`)).toBeVisible();

      // Verify unlisted SPL mint is blocked by the {SOL/wSOL, USDC, USDT} allowlist.
      await fieldControl(solMaker.page, "Classic SPL Mint").fill(SOL_ARBITER.pubkey);
      await expect(
        solMaker.page.getByText(
          "Unsupported collateral mint: OpenBet on Solana only accepts SOL (wSOL), USDC, and USDT.",
        ),
      ).toBeVisible();

      await solMaker.page.locator("button", { hasText: "Native SOL (wSOL)" }).click();
      await expect(
        solMaker.page.getByRole("checkbox", { name: "Use native SOL (auto-wrap to wSOL)" }),
      ).toBeChecked();

      await fieldControl(solMaker.page, "Maker stake").fill("0.4");
      await fieldControl(solMaker.page, "Taker stake").fill("0.4");

      const nowSec = Math.floor(Date.now() / 1000);
      await fieldControl(solMaker.page, "Accept deadline").fill(formatDateTimeLocal(nowSec + 3600));
      await fieldControl(solMaker.page, "Expiry").fill(formatDateTimeLocal(nowSec + 7200));
      await fieldControl(solMaker.page, "Resolve deadline").fill(
        formatDateTimeLocal(nowSec + 21_600),
      );

      const solTermsTitle = "Solana v1.1 Native wSOL Optimistic Arbitration";
      await fieldControl(solMaker.page, "Terms title").fill(solTermsTitle);
      await fieldControl(solMaker.page, "Outcome 1").fill("Solana Up");
      await fieldControl(solMaker.page, "Outcome 2").fill("Solana Down");

      // Verify Pyth Pull Oracle Hermes v2 preview & discovery controls render cleanly before switching to OptimisticBond.
      await solMaker.page.route("**/v2/updates/price/latest**", (route) =>
        route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            binary: {
              encoding: "base64",
              data: ["UE5BVQEAAAA="],
            },
            parsed: [
              {
                id: "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d",
                price: {
                  price: "18525000000",
                  conf: "12000000",
                  expo: -8,
                  publish_time: nowSec - 5,
                },
                ema_price: {
                  price: "18510000000",
                  conf: "11000000",
                  expo: -8,
                  publish_time: nowSec - 5,
                },
                metadata: {
                  prev_publish_time: nowSec - 6,
                },
              },
            ],
          }),
        }),
      );
      await solMaker.page.getByRole("button", { name: /Pyth/i }).click();
      await solMaker.page.getByRole("button", { name: "SOL / USD", exact: true }).click();
      await solMaker.page.getByRole("button", { name: "Check Hermes", exact: true }).click();
      await expect(solMaker.page.getByText(/185\.25/)).toBeVisible();
      await solMaker.page.unroute("**/v2/updates/price/latest**");

      await solMaker.page.getByRole("button", { name: /Optimistic Bond Resolver/i }).click();
      await fieldControl(solMaker.page, "Bond amount").fill("0.1");
      await fieldControl(solMaker.page, "Challenge window (seconds)").fill("3600");
      await fieldControl(solMaker.page, "Settlement buffer (seconds)").fill("3600");
      await solMaker.page
        .getByPlaceholder("Base58 Solana public key")
        .first()
        .fill(SOL_ARBITER.pubkey);
      await solMaker.page.getByLabel("Allow early proposals").check();

      await solMaker.page.getByRole("button", { name: "Create market", exact: true }).click();
      await expect(
        solMaker.page.getByText("Market created. Open the shareable deep link to view it."),
      ).toBeVisible();

      const shareUrlText = (
        await solMaker.page
          .locator("p")
          .filter({ hasText: /\?family=solana&cluster=localnet&kind=core/ })
          .first()
          .textContent()
      )?.trim();
      expect(shareUrlText).toBeTruthy();
      const parsedShare = new URL(shareUrlText!);
      const betPda = parsedShare.searchParams.get("market");
      expect(betPda).toBeTruthy();

      // Ensure terms are stored in Companion before opening the bare link in a fresh browser context.
      await solMaker.page.getByRole("button", { name: "Publish terms to Companion" }).first().click();
      await expect(solMaker.page.getByText("Transaction confirmed.").first()).toBeVisible();

      const bareSolanaUrl = `${h.webBaseUrl}/?family=solana&cluster=localnet&kind=core&program=${h.solanaProgramId}&market=${betPda}`;

      // 2. Fresh Taker browser context opens bare Solana URL (no ?payload= or ?cid=), recovers terms, and accepts with native SOL.
      await solTaker.page.goto(bareSolanaUrl);
      await connectSolanaBrowserWallet(solTaker.page, SOL_TAKER.pubkey);
      await expect(
        solTaker.page.getByText(
          "Terms recovered from the Companion service and re-verified locally.",
        ),
      ).toBeVisible();
      await expect(solTaker.page.getByText(solTermsTitle)).toBeVisible();

      await solTaker.page
        .getByRole("checkbox", {
          name: "Use native SOL (auto-wrap to wSOL)",
        })
        .check();
      await solTaker.page.getByRole("button", { name: "Accept bet", exact: true }).click();
      await expect(
        solTaker.page.getByText("Locked", { exact: true }).first(),
      ).toBeVisible();

      // 3. Maker proposes Outcome 1 (Tag 20: ProposeOptimisticOutcome) funded from native SOL.
      await solMaker.page.goto(bareSolanaUrl);
      await connectSolanaBrowserWallet(solMaker.page, SOL_MAKER.pubkey);
      await expect(solMaker.page.getByText("Optimistic Bond Resolver").first()).toBeVisible();
      await fieldControl(solMaker.page, "Proposed outcome").selectOption("1");
      await solMaker.page
        .getByRole("checkbox", {
          name: "Use native SOL (auto-wrap to wSOL)",
        })
        .check();
      await solMaker.page.getByRole("button", { name: "Propose outcome", exact: true }).click();
      await expect(solMaker.page.getByText("Proposed", { exact: true })).toBeVisible();

      // 4. Taker challenges the proposal (Tag 21: ChallengeOptimisticOutcome) funded from native SOL.
      await solTaker.page.reload();
      await connectSolanaBrowserWallet(solTaker.page, SOL_TAKER.pubkey);
      await expect(solTaker.page.getByText("Proposed", { exact: true })).toBeVisible();
      await solTaker.page
        .getByRole("checkbox", {
          name: "Use native SOL (auto-wrap to wSOL)",
        })
        .check();
      await solTaker.page.getByRole("button", { name: "Challenge proposal", exact: true }).click();
      await expect(solTaker.page.getByText("Challenged", { exact: true })).toBeVisible();

      // 5. Arbiter signs Ed25519 ArbitrateVote ticket and publishes it to Companion Ticket Relay.
      await solArbiter.page.goto(bareSolanaUrl);
      await connectSolanaBrowserWallet(solArbiter.page, SOL_ARBITER.pubkey);
      await expect(solArbiter.page.getByText("Challenged", { exact: true })).toBeVisible();
      await fieldControl(solArbiter.page, "Ruling outcome").selectOption("1");
      await solArbiter.page
        .getByRole("button", { name: "Sign WitnessVote ticket", exact: true })
        .click();
      await solArbiter.page
        .locator("button", { hasText: "Publish arbitration ticket to relay" })
        .click();
      await expect(solArbiter.page.getByText("Transaction confirmed.")).toBeVisible();

      // 6. Maker fetches arbitration ticket from Companion Relay, records votes + arbitrates (Tags 22 & 23), and resolves market.
      await solMaker.page.reload();
      await connectSolanaBrowserWallet(solMaker.page, SOL_MAKER.pubkey);
      await expect(solMaker.page.getByText("Challenged", { exact: true })).toBeVisible();
      await fieldControl(solMaker.page, "Ruling outcome").selectOption("1");
      await solMaker.page
        .locator("button", { hasText: "Fetch arbitration tickets from relay" })
        .click();
      await expect(solMaker.page.getByText("1 ticket(s) synced from the relay.")).toBeVisible();

      await solMaker.page
        .getByRole("button", { name: "Record witness votes", exact: true })
        .click();
      await expect(solMaker.page.getByText("Arbitrated", { exact: true })).toBeVisible();

      await solMaker.page.getByRole("button", { name: "Resolve market", exact: true }).click();
      await expect(solMaker.page.getByText("Resolved", { exact: true }).first()).toBeVisible();

      // 7. Maker claims 2x bond (Tag 24) with Unwrap wSOL, closes OptimisticState (Tag 25),
      //    closes OptimisticTally (Tag 26), and claims bet pot (ClaimBet) with Unwrap wSOL.
      const solClaimBondBtn = solMaker.page.getByRole("button", {
        name: "Claim bond",
        exact: true,
      });
      await solClaimBondBtn.click();
      await expect(solClaimBondBtn).toBeDisabled();

      const closeStateBtn = solMaker.page.getByRole("button", {
        name: "Close optimistic state",
        exact: true,
      });
      await closeStateBtn.click();
      await expect(closeStateBtn).toBeDisabled();

      const closeTallyBtn = solMaker.page.getByRole("button", {
        name: "Close vote tally",
        exact: true,
      });
      await closeTallyBtn.click();
      await expect(
        solMaker.page.getByText("Vote tally closed and rent reclaimed."),
      ).toBeVisible();

      await solMaker.page.getByRole("button", { name: "Claim", exact: true }).click();
      await expect(solMaker.page.getByText("Payout claimed.")).toBeVisible();

      // Verify on-chain that OptimisticState, OptimisticVault, OptimisticTally, and Maker's wSOL ATA are all closed!
      const optimisticStatePda = deriveOptimisticStatePda(h.solanaProgramId, betPda!);
      const optimisticVaultPda = deriveOptimisticVaultPda(h.solanaProgramId, betPda!);
      const optimisticTallyPda = deriveOptimisticTallyPda(h.solanaProgramId, betPda!, 1, false);
      const makerWsolAta = deriveAssociatedTokenAddress(SOL_MAKER.pubkey, WSOL_MINT);

      await expect
        .poll(async () => {
          const infos = await solanaRpcCall<{ value: Array<unknown | null> }>(
            h.solanaRpcUrl,
            "getMultipleAccounts",
            [
              [optimisticStatePda, optimisticVaultPda, optimisticTallyPda, makerWsolAta],
              { encoding: "base64", commitment: "confirmed" },
            ],
          );
          return infos.value;
        })
        .toEqual([null, null, null, null]);

      // 7b. v1.2: close the settled Bet PDA into a permanent 9-byte OBCLOSED tombstone
      //     and close the SPL bet vault for rent reclamation.
      await solMaker.page.reload();
      await connectSolanaBrowserWallet(solMaker.page, SOL_MAKER.pubkey);
      const closeBetBtn = solMaker.page.getByRole("button", {
        name: "Close Bet and reclaim rent",
        exact: true,
      });
      await expect(closeBetBtn).toBeVisible();
      await closeBetBtn.click();
      await expect(solMaker.page.getByText("Tombstoned (OBCLOSED)").first()).toBeVisible();

      const betVaultPda = deriveBetVaultPda(h.solanaProgramId, betPda!);
      await expect
        .poll(async () => {
          const infos = await solanaRpcCall<{
            value: Array<{ data?: [string, string] } | null>;
          }>(h.solanaRpcUrl, "getMultipleAccounts", [
            [betPda, betVaultPda],
            { encoding: "base64", commitment: "confirmed" },
          ]);
          const marketInfo = infos.value[0];
          if (!marketInfo || !Array.isArray(marketInfo.data)) return null;
          const raw = Buffer.from(marketInfo.data[0], "base64");
          return {
            length: raw.length,
            prefix: raw.subarray(0, 8).toString("utf8"),
            kind: raw.length > 8 ? raw[8] : null,
            vault: infos.value[1],
          };
        })
        .toEqual({ length: 9, prefix: "OBCLOSED", kind: 1, vault: null });

      // 8. Sync Companion Solana SQLite snapshot and verify SolanaPortfolioDashboard renders Indexer badge.
      await h.companion.syncSolanaOnce("localnet", h.solanaProgramId);
      await solTaker.page.goto(`${h.webBaseUrl}/?family=solana&view=portfolio`);
      await connectSolanaBrowserWallet(solTaker.page, SOL_TAKER.pubkey);
      await expect(solTaker.page.getByRole("heading", { name: "Portfolio" })).toBeVisible();
      await expect(solTaker.page.getByText("Indexer", { exact: true })).toBeVisible();
    } finally {
      await solMaker.context.close();
      await solTaker.context.close();
      await solArbiter.context.close();
    }
  });

  test("Companion v1.2: GET /v1/og.png returns valid PNG bytes and GET /v1/events streams connected plus live terms updates", async () => {
    expect(harness).not.toBeNull();
    const h = harness!;

    const pngResponse = await fetch(
      `${h.companionUrl}/v1/og.png?chain=31337&kind=order&contract=${h.evmContracts.order}&id=1`,
    );
    expect(pngResponse.status).toBe(200);
    expect(pngResponse.headers.get("content-type")).toBe("image/png");
    const pngBytes = new Uint8Array(await pngResponse.arrayBuffer());
    expect(pngBytes.length).toBeGreaterThan(8);
    expect(Array.from(pngBytes.slice(0, 8))).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

    const controller = new AbortController();
    const sseResponse = await fetch(`${h.companionUrl}/v1/events`, {
      headers: { Accept: "text/event-stream" },
      signal: controller.signal,
    });
    expect(sseResponse.status).toBe(200);
    expect(sseResponse.headers.get("content-type")).toContain("text/event-stream");
    const reader = sseResponse.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const readUntil = async (marker: string, timeoutMs = 10_000): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        if (buffer.includes(marker)) return;
      }
      throw new Error(`SSE stream did not deliver ${marker}: ${buffer.slice(-400)}`);
    };

    try {
      await readUntil("event: connected");
      const termsJson = JSON.stringify({
        v: 1,
        title: "Companion v1.2 SSE Live Update",
        outcomes: ["Yes", "No"],
      });
      const termsHash = keccak256(stringToBytes(termsJson));
      const putResponse = await fetch(`${h.companionUrl}/v1/terms/${termsHash}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: termsJson,
      });
      expect(putResponse.status).toBe(200);
      await readUntil("event: terms.published");
      expect(buffer).toContain(termsHash);
    } finally {
      controller.abort();
      await reader.cancel().catch(() => {});
    }
  });

  test("EVM v1.2: single-tx OpenBetNativeRouter ETH & EIP-2612 mUSDC order creation, partial fills, resolution, and claim", async ({
    browser,
  }) => {
    expect(harness).not.toBeNull();
    const h = harness!;
    const anvilClient = createPublicClient({
      cacheTime: 0,
      transport: viemHttp(h.anvilRpcUrl),
    });

    const maker = await openDualStackContext(browser, {
      evmPrivateKey: ANVIL_MAKER_PK,
      solanaWallet: SOL_MAKER,
      anvilRpcUrl: h.anvilRpcUrl,
    });
    const taker = await openDualStackContext(browser, {
      evmPrivateKey: ANVIL_TAKER_PK,
      solanaWallet: SOL_TAKER,
      anvilRpcUrl: h.anvilRpcUrl,
    });

    try {
      await maker.page.goto(`${h.webBaseUrl}/?view=order`);
      await maker.page.getByRole("banner").getByRole("button", { name: "Connect wallet" }).click();
      await maker.page.getByRole("banner").getByRole("button", { name: /Injected/i }).click();
      await expect(maker.page.getByRole("banner")).toContainText("Foundry");

      // 1. Native ETH order creation through the router in a single transaction.
      await maker.page.getByRole("button", { name: /^WETH9 · 0x/ }).click();
      await expect(maker.page.getByLabel("Use native ETH (auto-wrap to WETH9)")).toBeChecked();
      await fieldControl(maker.page, "Total maker stake").fill("0.5");
      await fieldControl(maker.page, "Total taker stake").fill("0.5");
      await fieldControl(maker.page, "Minimum fill amount").fill("0");
      await fieldControl(maker.page, "Max fill per user").fill("0");
      const block = await anvilClient.getBlock();
      const baseNow = Number(block.timestamp);
      await fieldControl(maker.page, "Fill close time").fill(
        formatDateTimeLocal(baseNow + 3600),
      );
      await fieldControl(maker.page, "Expiry").fill(formatDateTimeLocal(baseNow + 7200));
      await fieldControl(maker.page, "Resolve deadline").fill(
        formatDateTimeLocal(baseNow + 21_600),
      );
      await fieldControl(maker.page, "Title").fill("EVM v1.2 Native Partial-Fill Order");
      await fieldControl(maker.page, "Outcome 1").fill("Yes");
      await fieldControl(maker.page, "Outcome 2").fill("No");
      await maker.page.getByRole("button", { name: /Optimistic Bond Resolver/i }).click();
      await fieldControl(maker.page, "Bond amount").fill("0.2");
      await fieldControl(maker.page, "Challenge window (seconds)").fill("3600");
      await fieldControl(maker.page, "Settlement buffer (seconds)").fill("3600");
      await maker.page.getByPlaceholder("0x...").first().fill(ANVIL_ARBITER_ADDR);
      await maker.page.getByLabel("Allow early proposals").check();

      const beforeNativeOrder = await anvilClient.getBlockNumber();
      await maker.page.getByRole("button", { name: "Create Order", exact: true }).click();
      await expect(
        maker.page.getByText(/\?chain=31337&kind=order&contract=/).first(),
      ).toBeVisible();
      const afterNativeOrder = await anvilClient.getBlockNumber();
      expect(afterNativeOrder - beforeNativeOrder).toBe(1n);

      const nativeShareText = (
        await maker.page
          .locator("p")
          .filter({ hasText: /\?chain=31337&kind=order&contract=/ })
          .first()
          .textContent()
      )?.trim();
      expect(nativeShareText).toBeTruthy();
      const nativeShare = new URL(nativeShareText!);
      const orderId = BigInt(nativeShare.searchParams.get("id") ?? "0");
      expect(orderId).toBeGreaterThan(0n);
      const createdOrder = await anvilClient.readContract({
        address: h.evmContracts.order,
        abi: OpenBetOrderABI,
        functionName: "getOrder",
        args: [orderId],
      });
      expect(createdOrder.maker.toLowerCase()).toBe(ANVIL_MAKER_ADDR.toLowerCase());
      expect(createdOrder.token.toLowerCase()).toBe(h.evmMocks.weth9.toLowerCase());

      // 2. mUSDC order creation through the router using an EIP-2612 permit in one transaction.
      await maker.page.getByRole("button", { name: /^mUSDC · 0x/ }).click();
      await fieldControl(maker.page, "Total maker stake").fill("10");
      await fieldControl(maker.page, "Total taker stake").fill("10");
      await fieldControl(maker.page, "Title").fill("EVM v1.2 EIP-2612 Permit Order");
      const beforePermitOrder = await anvilClient.getBlockNumber();
      await maker.page.getByRole("button", { name: "Create Order", exact: true }).click();
      await expect
        .poll(async () =>
          anvilClient.readContract({
            address: h.evmContracts.order,
            abi: OpenBetOrderABI,
            functionName: "nextOrderId",
          }),
        )
        .toBe(orderId + 2n);
      const afterPermitOrder = await anvilClient.getBlockNumber();
      expect(afterPermitOrder - beforePermitOrder).toBe(1n);
      const permitOrder = await anvilClient.readContract({
        address: h.evmContracts.order,
        abi: OpenBetOrderABI,
        functionName: "getOrder",
        args: [orderId + 1n],
      });
      expect(permitOrder.token.toLowerCase()).toBe(h.evmMocks.usdc.toLowerCase());

      // 3. Taker fills the native ETH order twice in 0.25 ETH slices (partial fills).
      const orderUrl = `${h.webBaseUrl}/?chain=31337&kind=order&contract=${h.evmContracts.order}&id=${orderId}`;
      await taker.page.goto(orderUrl);
      await taker.page.getByRole("banner").getByRole("button", { name: "Connect wallet" }).click();
      await taker.page.getByRole("banner").getByRole("button", { name: /Injected/i }).click();
      await expect(taker.page.getByRole("banner")).toContainText("Foundry");
      await expect(taker.page.getByRole("heading", { name: "Order details", level: 1 })).toBeVisible();
      await taker.page.getByLabel("Use native ETH (auto-wrap to WETH9)").first().check();
      await fieldControl(taker.page, "Fill amount").fill("0.25");
      await taker.page.getByRole("button", { name: "Fill order", exact: true }).click();
      await expect(
        taker.page.getByText("Order filled. Your additive slice is recorded."),
      ).toBeVisible();
      await expect
        .poll(async () => {
          const current = await anvilClient.readContract({
            address: h.evmContracts.order,
            abi: OpenBetOrderABI,
            functionName: "getOrder",
            args: [orderId],
          });
          return current.filledTakerStake;
        })
        .toBe(250_000_000_000_000_000n);
      await fieldControl(taker.page, "Fill amount").fill("0.25");
      await taker.page.getByRole("button", { name: "Fill order", exact: true }).click();
      await expect
        .poll(async () => {
          const current = await anvilClient.readContract({
            address: h.evmContracts.order,
            abi: OpenBetOrderABI,
            functionName: "getOrder",
            args: [orderId],
          });
          return [current.filledTakerStake, current.matchedMakerStake];
        })
        .toEqual([500_000_000_000_000_000n, 500_000_000_000_000_000n]);

      // 4. Warp past fillCloseTime (observationStart), propose MakerWins via OptimisticBond,
      //    warp past the challenge window, finalize, and claim bond + payout via native ETH router unwrap.
      await fetch(h.anvilRpcUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "evm_increaseTime",
          params: [3605],
        }),
      });
      await fetch(h.anvilRpcUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "evm_mine", params: [] }),
      });

      await maker.page.goto(orderUrl);
      await expect(maker.page.getByRole("banner")).toContainText("Foundry");
      await expect(maker.page.getByRole("heading", { name: "Order details", level: 1 })).toBeVisible();
      await fieldControl(maker.page, "Proposed outcome").selectOption("1");
      await maker.page.getByLabel("Use native ETH (auto-wrap to WETH9)").last().check();
      await maker.page.getByRole("button", { name: "Propose outcome", exact: true }).click();
      await expect(maker.page.getByText("Proposed", { exact: true })).toBeVisible();

      await fetch(h.anvilRpcUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "evm_increaseTime",
          params: [3615],
        }),
      });
      await fetch(h.anvilRpcUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "evm_mine", params: [] }),
      });
      await maker.page.getByRole("banner").getByRole("button", { name: "Refresh" }).click();
      await maker.page.getByRole("button", { name: "Submit resolution", exact: true }).click();
      await expect(maker.page.getByText("Order resolved by the resolver.")).toBeVisible();

      await maker.page
        .getByLabel("Unwrap WETH9 to native ETH (1 transaction)")
        .first()
        .check();
      const claimBondBtn = maker.page.getByRole("button", { name: "Claim bond", exact: true });
      await claimBondBtn.click();
      await expect(claimBondBtn).toBeDisabled();

      await maker.page
        .getByLabel("Unwrap WETH9 to native ETH (1 transaction)")
        .last()
        .check();
      await maker.page.getByRole("button", { name: "Claim payout", exact: true }).click();
      await expect(maker.page.getByText("Payout claimed.")).toBeVisible();

      const unwrapWethBtn = maker.page.getByRole("button", {
        name: "Unwrap WETH9",
        exact: true,
      });
      if ((await unwrapWethBtn.count()) > 0) {
        await unwrapWethBtn.first().click();
      }
      await expect
        .poll(async () =>
          anvilClient.readContract({
            address: h.evmMocks.weth9,
            abi: ERC20_BALANCE_ABI,
            functionName: "balanceOf",
            args: [ANVIL_MAKER_ADDR],
          }),
        )
        .toBe(0n);
    } finally {
      await maker.context.close();
      await taker.context.close();
    }
  });

  test("Solana v1.2: fixed-odds partial-fill order creation, partial fill, witness resolution, claim, and OBCLOSED rent reclamation", async ({
    browser,
  }) => {
    expect(harness).not.toBeNull();
    const h = harness!;

    const orderMaker = await openDualStackContext(browser, {
      evmPrivateKey: ANVIL_MAKER_PK,
      solanaWallet: SOL_MAKER,
      anvilRpcUrl: h.anvilRpcUrl,
    });
    const orderTaker = await openDualStackContext(browser, {
      evmPrivateKey: ANVIL_TAKER_PK,
      solanaWallet: SOL_TAKER,
      anvilRpcUrl: h.anvilRpcUrl,
    });
    const orderArbiter = await openDualStackContext(browser, {
      evmPrivateKey: ANVIL_ARBITER_PK,
      solanaWallet: SOL_ARBITER,
      anvilRpcUrl: h.anvilRpcUrl,
    });

    const connectSolanaBrowserWallet = async (page: Page, expectedPubkey: string) => {
      const banner = page.getByRole("banner");
      const shortPubkey = `${expectedPubkey.slice(0, 4)}…${expectedPubkey.slice(-4)}`;
      await expect(banner).toContainText("Localnet");
      await expect(banner).not.toContainText("Loading...");
      const connectBtn = banner.getByRole("button", { name: "Connect Solana wallet" });
      await expect(connectBtn.or(banner.getByText(shortPubkey))).toBeVisible();
      if ((await connectBtn.count()) > 0) {
        await connectBtn.click();
        await banner.getByRole("button", { name: /Browser Wallet/i }).click();
      }
      await expect(banner).toContainText(shortPubkey);
    };

    try {
      // 1. Maker creates a public fixed-odds wSOL order with a 1-of-1 inline witness
      //    (SOL_ARBITER) and allowEarlyResolve enabled so no clock warp is required.
      await orderMaker.page.goto(`${h.webBaseUrl}/?family=solana&view=order`);
      await connectSolanaBrowserWallet(orderMaker.page, SOL_MAKER.pubkey);
      await expect(
        orderMaker.page.getByText(`Connected as ${SOL_MAKER.pubkey}`),
      ).toBeVisible();

      await orderMaker.page.locator("button", { hasText: "Native SOL (wSOL)" }).click();
      await expect(
        orderMaker.page.getByRole("checkbox", {
          name: "Use native SOL (auto-wrap to wSOL)",
        }),
      ).toBeChecked();

      await fieldControl(orderMaker.page, "Total maker stake").fill("0.4");
      await fieldControl(orderMaker.page, "Total taker stake").fill("0.4");

      const chainNow = await readSolanaClockUnixTimestamp(h.solanaRpcUrl);
      const fillCloseSec = chainNow + 20;
      const expirySec = fillCloseSec + 3600;
      const resolveDeadlineSec = expirySec + 3600;
      await fieldControl(orderMaker.page, "Fill close time").fill(
        formatDateTimeLocalWithSeconds(fillCloseSec),
      );
      await fieldControl(orderMaker.page, "Expiry").fill(
        formatDateTimeLocalWithSeconds(expirySec),
      );
      await fieldControl(orderMaker.page, "Resolve deadline").fill(
        formatDateTimeLocalWithSeconds(resolveDeadlineSec),
      );

      const orderTitle = "Solana v1.2 Fixed-Odds Partial-Fill Order";
      await fieldControl(orderMaker.page, "Terms title").fill(orderTitle);
      await fieldControl(orderMaker.page, "Outcome 1").fill("Yes");
      await fieldControl(orderMaker.page, "Outcome 2").fill("No");
      await orderMaker.page
        .getByPlaceholder("Base58 Solana public key")
        .first()
        .fill(SOL_ARBITER.pubkey);
      await orderMaker.page.getByLabel("Allow early resolution").check();

      await orderMaker.page
        .getByRole("button", { name: "Create Order", exact: true })
        .click();
      await expect(
        orderMaker.page.getByText(
          "Market created. Open the shareable deep link to view it.",
        ),
      ).toBeVisible();

      const shareUrlText = (
        await orderMaker.page
          .locator("p")
          .filter({ hasText: /\?family=solana&cluster=localnet&kind=order/ })
          .first()
          .textContent()
      )?.trim();
      expect(shareUrlText).toBeTruthy();
      const parsedShare = new URL(shareUrlText!);
      const orderPda = parsedShare.searchParams.get("market");
      expect(orderPda).toBeTruthy();
      const orderUrl = `${h.webBaseUrl}/?family=solana&cluster=localnet&kind=order&program=${h.solanaProgramId}&market=${orderPda}`;

      const createdOrder = await fetchSolanaOrderAccount(h.solanaRpcUrl, orderPda!);
      expect(createdOrder).not.toBeNull();
      expect(createdOrder!.maker).toBe(SOL_MAKER.pubkey);
      expect(createdOrder!.mint).toBe(WSOL_MINT);
      expect(createdOrder!.totalMakerStake).toBe(400_000_000n);
      expect(createdOrder!.totalTakerStake).toBe(400_000_000n);
      expect(createdOrder!.fillCloseTime).toBe(BigInt(fillCloseSec));
      expect(createdOrder!.status).toBe("Open");
      expect(createdOrder!.resolver.kind).toBe("SocialMultisigInline");

      // 2. Taker opens the order URL, connects, and submits a 0.2 SOL partial fill.
      await orderTaker.page.goto(orderUrl);
      await connectSolanaBrowserWallet(orderTaker.page, SOL_TAKER.pubkey);
      await expect(
        orderTaker.page.getByRole("heading", { name: "Order details", level: 1 }),
      ).toBeVisible();
      await fieldControl(orderTaker.page, "Fill amount").fill("0.2");
      await orderTaker.page
        .getByRole("button", { name: "Fill order", exact: true })
        .click();
      await expect(
        orderTaker.page.getByText("Order filled. Your additive slice is recorded."),
      ).toBeVisible();

      await expect
        .poll(async () => {
          const current = await fetchSolanaOrderAccount(h.solanaRpcUrl, orderPda!);
          return current ? [current.filledTakerStake, current.matchedMakerStake] : null;
        })
        .toEqual([200_000_000n, 200_000_000n]);

      // 3. Wait for fill_close_time, then Arbiter records the 1-of-1 witness vote for
      //    outcome 1 (MakerWins) and resolves the order in the Witness Voting Studio.
      await expect
        .poll(
          async () => {
            return (await readSolanaClockUnixTimestamp(h.solanaRpcUrl)) >= fillCloseSec;
          },
          { timeout: 60_000 },
        )
        .toBe(true);

      await orderArbiter.page.goto(orderUrl);
      await connectSolanaBrowserWallet(orderArbiter.page, SOL_ARBITER.pubkey);
      await expect(orderArbiter.page.getByText("Witness Voting Studio")).toBeVisible();
      await fieldControl(orderArbiter.page, "Vote outcome").selectOption("1");
      await orderArbiter.page
        .getByRole("button", { name: "Record my witness vote", exact: true })
        .click();
      await expect(
        orderArbiter.page.getByText("Resolved", { exact: true }).first(),
      ).toBeVisible();

      await expect
        .poll(async () => {
          const current = await fetchSolanaOrderAccount(h.solanaRpcUrl, orderPda!);
          return current ? [current.status, current.finalOutcome] : null;
        })
        .toEqual(["Resolved", "MakerWins"]);

      // 4. Maker claims the full 0.2 unmatched + 0.2 matched + 0.2 fill = 0.6 SOL payout.
      await orderMaker.page.goto(orderUrl);
      await connectSolanaBrowserWallet(orderMaker.page, SOL_MAKER.pubkey);
      await expect(
        orderMaker.page.getByRole("heading", { name: "Order details", level: 1 }),
      ).toBeVisible();
      const claimBtn = orderMaker.page.getByRole("button", {
        name: "Claim payout",
        exact: true,
      });
      await expect(claimBtn).toBeEnabled();
      await claimBtn.click();
      await expect(claimBtn).toBeDisabled();

      await expect
        .poll(async () => {
          const current = await fetchSolanaOrderAccount(h.solanaRpcUrl, orderPda!);
          return current ? [current.makerClaimed, current.unmatchedWithdrawn] : null;
        })
        .toEqual([true, true]);

      // 5. Maker executes CloseOrder (Tag 37) to tombstone the OrderAccount and close the vault.
      await orderMaker.page.reload();
      await connectSolanaBrowserWallet(orderMaker.page, SOL_MAKER.pubkey);
      const closeOrderBtn = orderMaker.page.getByRole("button", {
        name: "Close Order and reclaim rent",
        exact: true,
      });
      await expect(closeOrderBtn).toBeVisible();
      await closeOrderBtn.click();
      await expect(
        orderMaker.page.getByText("Tombstoned (OBCLOSED)").first(),
      ).toBeVisible();

      const orderVaultPda = deriveOrderVaultPda(h.solanaProgramId, orderPda!).address;
      const orderFillPda = deriveOrderFillPda(
        h.solanaProgramId,
        orderPda!,
        SOL_TAKER.pubkey,
      ).address;
      await expect
        .poll(async () => {
          const infos = await solanaRpcCall<{
            value: Array<{ data?: [string, string] } | null>;
          }>(h.solanaRpcUrl, "getMultipleAccounts", [
            [orderPda, orderVaultPda],
            { encoding: "base64", commitment: "confirmed" },
          ]);
          const orderInfo = infos.value[0];
          if (!orderInfo || !Array.isArray(orderInfo.data)) return null;
          const raw = Buffer.from(orderInfo.data[0], "base64");
          return {
            length: raw.length,
            prefix: raw.subarray(0, 8).toString("utf8"),
            kind: raw.length > 8 ? raw[8] : null,
            vault: infos.value[1],
          };
        })
        .toEqual({ length: 9, prefix: "OBCLOSED", kind: 3, vault: null });

      // 6. Taker closes the OrderFillAccount (Tag 38) now that the parent is tombstoned.
      await orderTaker.page.goto(orderUrl);
      await connectSolanaBrowserWallet(orderTaker.page, SOL_TAKER.pubkey);
      const closeFillBtn = orderTaker.page.getByRole("button", {
        name: "Close Order Fill account and reclaim rent",
        exact: true,
      });
      await expect(closeFillBtn).toBeVisible();
      await closeFillBtn.click();
      await expect(closeFillBtn).toBeHidden();

      await expect
        .poll(async () => {
          const infos = await solanaRpcCall<{ value: Array<unknown | null> }>(
            h.solanaRpcUrl,
            "getMultipleAccounts",
            [[orderFillPda], { encoding: "base64", commitment: "confirmed" }],
          );
          return infos.value[0];
        })
        .toBeNull();
    } finally {
      await orderMaker.context.close();
      await orderTaker.context.close();
      await orderArbiter.context.close();
    }
  });
});
