/**
 * Dependency-free Solana JSON-RPC client for the OpenBet v1 static frontend.
 *
 * Uses the browser-native `fetch` API and the pure-TS codecs so the web app
 * never pulls `@solana/web3.js` (which transitively depends on the vulnerable
 * `bigint-buffer` package).
 */

import {
  BPF_UPGRADEABLE_LOADER_ID,
  bytesToPubkey,
  encodeBase58,
  parseSolanaPubkey,
  pubkeyToBytes,
  SPL_TOKEN_PROGRAM_ID,
  SYS_PROGRAM_ID,
  SYSVAR_CLOCK_ID,
} from "./base58";
import {
  base64ToBytes,
  bytesToBase64,
  readI64LE,
  readU32LE,
  readU64LE,
} from "./bytes";
import {
  BET_ACCOUNT_LEN,
  BET_DISCRIMINATOR,
  BET_OUTCOME_CODES,
  BET_STATUS_CODES,
  CLOSED_MARKET_DISCRIMINATOR,
  CLOSED_MARKET_TOMBSTONE_LEN,
  MARKET_KIND_CODES,
  ORDER_ACCOUNT_LEN,
  ORDER_DISCRIMINATOR,
  ORDER_FILL_ACCOUNT_LEN,
  ORDER_FILL_DISCRIMINATOR,
  decodeBetAccount,
  decodeClosedMarketTombstone,
  decodeOptimisticStateAccount,
  decodeOptimisticTallyAccount,
  decodeOrderAccount,
  decodeOrderFillAccount,
  decodePoolAccount,
  decodePoolPositionAccount,
  decodeVoteTallyAccount,
  decodeWitnessSetAccount,
  isTombstonedMarketData,
  OPTIMISTIC_STATE_ACCOUNT_LEN,
  OPTIMISTIC_STATE_DISCRIMINATOR,
  OPTIMISTIC_TALLY_ACCOUNT_LEN,
  OPTIMISTIC_TALLY_DISCRIMINATOR,
  POOL_ACCOUNT_LEN,
  POOL_DISCRIMINATOR,
  POOL_POSITION_ACCOUNT_LEN,
  POOL_POSITION_DISCRIMINATOR,
  POOL_STATUS_CODES,
  VOTE_TALLY_ACCOUNT_LEN,
  VOTE_TALLY_DISCRIMINATOR,
  type BetAccountData,
  type BetOutcome,
  type BetStatus,
  type OptimisticStateAccountData,
  type OptimisticTallyAccountData,
  type OrderAccountData,
  type OrderFillAccountData,
  type PoolAccountData,
  type PoolPositionAccountData,
  type PoolStatus,
  type VoteTallyAccountData,
  type WitnessSetAccountData,
} from "./codecs";
import {
  deriveBetPda,
  deriveOptimisticStatePda,
  deriveOptimisticTallyPda,
  deriveOrderFillPda,
  deriveOrderPda,
  derivePositionPda,
  derivePoolPda,
  deriveProgramDataAddress,
  deriveTallyPda,
  deriveWitnessSetPda,
} from "./pda";
import {
  beginTrackedTx,
  buildSolanaTxExplorerUrl,
  safelyTrack,
  settleTrackedTx,
} from "../lib/tx-tracker";

/** Base64-encoded account payload as returned by `getAccountInfo`. */
export interface SolanaRpcAccountInfo {
  readonly lamports: bigint;
  readonly owner: string;
  readonly executable: boolean;
  readonly rentEpoch: bigint;
  readonly space: number | null;
  readonly data: Uint8Array;
}

export interface SolanaRpcClientOptions {
  readonly url: string;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
  readonly commitment?: SolanaCommitment;
}

export type SolanaCommitment = "processed" | "confirmed" | "finalized";

export class SolanaRpcError extends Error {
  readonly code: number | null;
  readonly data: unknown;

  constructor(message: string, code: number | null = null, data: unknown = null) {
    super(message);
    this.name = "SolanaRpcError";
    this.code = code;
    this.data = data;
  }
}

export class SolanaTransactionError extends Error {
  readonly signature: string;

  constructor(signature: string, detail: string) {
    super(`Solana transaction ${signature} failed: ${detail}`);
    this.name = "SolanaTransactionError";
    this.signature = signature;
  }
}

/**
 * Thrown when the transaction's blockhash expires before confirmation.
 *
 * Callers MUST re-read on-chain state before rebuilding the transaction. In
 * particular, `PlaceBet` carries `expected_user_total_before` as a CAS guard:
 * re-signing with a new blockhash without re-reading
 * `PoolPositionAccount.total_stake` can double-count a stake that actually
 * landed on-chain.
 */
export class SolanaBlockhashExpiredError extends Error {
  readonly signature: string;
  readonly lastValidBlockHeight: number;
  readonly blockHeight: number;

  constructor(signature: string, lastValidBlockHeight: number, blockHeight: number) {
    super(
      `Blockhash expired before confirmation for ${signature} (block height ${blockHeight} > lastValidBlockHeight ${lastValidBlockHeight}). ` +
        "Re-read PoolPositionAccount.total_stake and rebuild expected_user_total_before before re-signing PlaceBet.",
    );
    this.name = "SolanaBlockhashExpiredError";
    this.signature = signature;
    this.lastValidBlockHeight = lastValidBlockHeight;
    this.blockHeight = blockHeight;
  }
}

export interface SignatureStatus {
  readonly slot: number;
  readonly confirmations: number | null;
  readonly err: unknown;
  readonly confirmationStatus: "processed" | "confirmed" | "finalized" | null;
}

export interface ProgramImmutabilityReport {
  readonly programId: string;
  readonly exists: boolean;
  readonly executable: boolean;
  readonly owner: string | null;
  readonly programDataAddress: string | null;
  readonly upgradeAuthority: string | null;
  readonly isImmutable: boolean;
}

export interface SplMintInfo {
  readonly mint: string;
  readonly decimals: number;
  readonly supply: bigint;
  readonly mintAuthority: string | null;
  readonly freezeAuthority: string | null;
  readonly isInitialized: boolean;
}

export interface SplTokenAccountBalance {
  readonly tokenAccount: string;
  readonly owner: string;
  readonly mint: string;
  readonly amount: bigint;
}

export interface SplMintAndBalance {
  readonly mint: string;
  readonly decimals: number;
  readonly accounts: readonly SplTokenAccountBalance[];
  readonly totalAmount: bigint;
}

export interface SolanaBetMarketSummary {
  readonly kind: "core";
  readonly address: string;
  readonly bump: number;
  readonly authBump: number;
  readonly vaultBump: number;
  readonly status: BetStatus;
  readonly finalOutcome: BetOutcome;
  readonly makerClaimed: boolean;
  readonly takerClaimed: boolean;
  readonly betSeed: bigint;
  readonly createdSlot: bigint;
  readonly createdAt: bigint;
  readonly maker: string;
  readonly taker: string;
  readonly mint: string;
  readonly vault: string;
}

export interface SolanaPoolMarketSummary {
  readonly kind: "pool";
  readonly address: string;
  readonly bump: number;
  readonly authBump: number;
  readonly vaultBump: number;
  readonly status: PoolStatus;
  readonly numOutcomes: number;
  readonly activeOutcomesCount: number;
  readonly finalOutcome: number;
  readonly poolSeed: bigint;
  readonly createdSlot: bigint;
  readonly createdAt: bigint;
  readonly creator: string;
  readonly mint: string;
  readonly vault: string;
  readonly gateSigner: string;
}

/** Header bytes returned by the explorer `dataSlice` (both markets fit in 167 bytes). */
export const MARKET_EXPLORER_SLICE_LENGTH = 168;

/** Inspected 9-byte `*b"OBCLOSED"` tombstone status for a closed market PDA. */
export interface SolanaMarketTombstone {
  readonly tombstoned: true;
  readonly marketKind: 1 | 2 | 3;
  readonly kindName: "core" | "pool" | "order";
}

export interface SolanaUserAccount<T> {
  readonly address: string;
  readonly account: T;
  /** True when the parent market PDA is a 9-byte `OBCLOSED` tombstone. */
  readonly parentTombstoned?: boolean;
  /** True when the child PDA can be closed immediately because its parent is tombstoned. */
  readonly immediatelyClosable?: boolean;
  /** Alias for `immediatelyClosable` used by portfolio rent-reclaim views. */
  readonly rentReclaimable?: boolean;
  /** Parsed parent tombstone when `parentTombstoned` is true. */
  readonly parentTombstone?: SolanaMarketTombstone;
}

export type SolanaClosableChildKind =
  | "pool_position"
  | "order_fill"
  | "vote_tally"
  | "optimistic_tally";

export interface SolanaClosableChildAccount {
  readonly kind: SolanaClosableChildKind;
  readonly address: string;
  readonly parent: string;
  readonly parentMarketKind: 1 | 2 | 3;
  readonly parentKindName: "core" | "pool" | "order";
  readonly account:
    | PoolPositionAccountData
    | OrderFillAccountData
    | VoteTallyAccountData
    | OptimisticTallyAccountData;
}

export interface SolanaUserPositionsAndDuties {
  readonly poolPositions: readonly SolanaUserAccount<PoolPositionAccountData>[];
  readonly voteTallies: readonly SolanaUserAccount<VoteTallyAccountData>[];
  readonly optimisticTallies: readonly SolanaUserAccount<OptimisticTallyAccountData>[];
  readonly optimisticStates: readonly SolanaUserAccount<OptimisticStateAccountData>[];
  readonly bets: readonly SolanaUserAccount<BetAccountData>[];
  readonly pools: readonly SolanaUserAccount<PoolAccountData>[];
  readonly orders: readonly SolanaUserAccount<OrderAccountData>[];
  readonly orderFills: readonly SolanaUserAccount<OrderFillAccountData>[];
  /**
   * Child accounts whose parent market PDA is already a 9-byte `OBCLOSED`
   * tombstone and can therefore be closed immediately for rent reclamation.
   */
  readonly immediatelyClosableAccounts: readonly SolanaClosableChildAccount[];
  /** True when `getProgramAccounts` was rejected (e.g. rate limited). */
  readonly rpcLimited: boolean;
}

export interface SolanaProgramMarketTombstone {
  readonly address: string;
  readonly marketKind: 1 | 2 | 3;
  readonly kindName: "core" | "pool" | "order";
}

export interface SolanaProgramMarkets {
  readonly bets: readonly SolanaUserAccount<BetAccountData>[];
  readonly pools: readonly SolanaUserAccount<PoolAccountData>[];
  readonly orders: readonly SolanaUserAccount<OrderAccountData>[];
  readonly tombstones: readonly SolanaProgramMarketTombstone[];
}

export interface SendAndConfirmParams {
  readonly transaction: Uint8Array | string;
  readonly lastValidBlockHeight: number;
  readonly commitment?: SolanaCommitment;
  readonly pollIntervalMs?: number;
  readonly timeoutMs?: number;
  /** Opt-in reporting to the global transaction tracker (toaster + explorer link). */
  readonly track?: SolanaTxTrackOptions;
}

export interface SolanaTxTrackOptions {
  /** Cluster key used to build the Solana Explorer link (e.g. `devnet`, `localnet`). */
  readonly cluster: string;
}

export interface ConfirmSignatureParams {
  readonly signature: string;
  readonly lastValidBlockHeight: number;
  readonly commitment?: SolanaCommitment;
  readonly pollIntervalMs?: number;
  readonly timeoutMs?: number;
  readonly track?: SolanaTxTrackOptions;
}

export interface SendAndConfirmResult {
  readonly signature: string;
  readonly confirmationStatus: "processed" | "confirmed" | "finalized";
  readonly slot: number | null;
}

const COMMITMENT_RANK: Record<SolanaCommitment, number> = {
  processed: 0,
  confirmed: 1,
  finalized: 2,
};

const MAX_MULTIPLE_ACCOUNTS = 100;

const BPF_LOADER_DEPRECATED_ID = "BPFLoader1111111111111111111111111111111111";
const BPF_LOADER_2_ID = "BPFLoader2111111111111111111111111111111111";
const NATIVE_LOADER_ID = "NativeLoader1111111111111111111111111111111";
const LOADER_V4_ID = "LoaderV411111111111111111111111111111111111";

interface RawAccountValue {
  readonly data?: [string, string] | string;
  readonly executable?: boolean;
  readonly lamports?: number | string;
  readonly owner?: string;
  readonly rentEpoch?: number | string;
  readonly space?: number;
}

function toBigInt(value: number | string | undefined): bigint {
  if (value === undefined || value === null) return 0n;
  try {
    return BigInt(value);
  } catch {
    return 0n;
  }
}

function decodeAccountValue(value: RawAccountValue | null | undefined): SolanaRpcAccountInfo | null {
  if (!value) return null;
  let data: Uint8Array;
  if (Array.isArray(value.data)) {
    data = base64ToBytes(value.data[0]);
  } else if (typeof value.data === "string") {
    data = base64ToBytes(value.data);
  } else {
    data = new Uint8Array(0);
  }
  return {
    lamports: toBigInt(value.lamports),
    owner: typeof value.owner === "string" ? value.owner : "",
    executable: value.executable === true,
    rentEpoch: toBigInt(value.rentEpoch),
    space: typeof value.space === "number" ? value.space : data.length,
    data,
  };
}

/**
 * On Solana, anyone can pre-fund a deterministic PDA with rent-exempt lamports
 * before initialization, creating a 0-byte account owned by the System Program.
 * The on-chain program treats that state as uninitialized (pre-funded PDA DoS
 * immunity), so account readers must do the same.
 */
function isUninitializedPdaAccount(info: SolanaRpcAccountInfo | null): boolean {
  return info === null || (info.owner === SYS_PROGRAM_ID && info.data.length === 0);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function assertLastValidBlockHeight(lastValidBlockHeight: number): void {
  if (!Number.isInteger(lastValidBlockHeight) || lastValidBlockHeight <= 0) {
    throw new SolanaRpcError(
      `lastValidBlockHeight must be a positive integer, got ${String(lastValidBlockHeight)}`,
    );
  }
}

function requireFetch(): typeof fetch {
  const impl = globalThis.fetch;
  if (typeof impl !== "function") {
    throw new SolanaRpcError("No fetch implementation available for Solana JSON-RPC");
  }
  return impl.bind(globalThis);
}

export class SolanaRpcClient {
  readonly url: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly defaultCommitment: SolanaCommitment;
  private nextRequestId = 0;

  constructor(options: SolanaRpcClientOptions) {
    const url = options.url?.trim();
    if (!url) throw new SolanaRpcError("SolanaRpcClient requires a non-empty RPC URL");
    this.url = url;
    this.fetchImpl = options.fetch ?? requireFetch();
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.defaultCommitment = options.commitment ?? "confirmed";
  }

  async request<T>(method: string, params: unknown[]): Promise<T> {
    this.nextRequestId += 1;
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), this.timeoutMs) : null;
    const fetchFn = this.fetchImpl;
    try {
      const response = await fetchFn(this.url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: this.nextRequestId, method, params }),
        signal: controller?.signal,
      });
      if (!response.ok) {
        throw new SolanaRpcError(`Solana JSON-RPC HTTP ${response.status} for ${method}`);
      }
      const payload = (await response.json()) as {
        result?: T;
        error?: { code?: number; message?: string; data?: unknown };
      };
      if (payload.error) {
        throw new SolanaRpcError(
          `Solana JSON-RPC ${method} failed (${payload.error.code ?? "unknown"}): ${payload.error.message ?? "unknown error"}`,
          payload.error.code ?? null,
          payload.error.data ?? null,
        );
      }
      if (payload.result === undefined) {
        throw new SolanaRpcError(`Solana JSON-RPC ${method} returned no result`);
      }
      return payload.result;
    } catch (error) {
      if (error instanceof SolanaRpcError) throw error;
      throw new SolanaRpcError(
        `Solana JSON-RPC ${method} transport error: ${(error as Error).message}`,
      );
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async getGenesisHash(): Promise<string> {
    const result = await this.request<string>("getGenesisHash", []);
    const parsed = parseSolanaPubkey(result, { allowDefault: true });
    if (parsed === null) {
      throw new SolanaRpcError(`getGenesisHash returned a malformed hash: ${String(result)}`);
    }
    return parsed;
  }

  async getSlot(commitment: SolanaCommitment = this.defaultCommitment): Promise<number> {
    return this.request<number>("getSlot", [{ commitment }]);
  }

  async getBlockHeight(commitment: SolanaCommitment = this.defaultCommitment): Promise<number> {
    return this.request<number>("getBlockHeight", [{ commitment }]);
  }

  /**
   * Reads recent prioritization fees from the cluster. `addresses` is optional
   * and capped at the RPC limit of 128 account addresses.
   */
  async getRecentPrioritizationFees(
    addresses?: readonly string[],
  ): Promise<Array<{ slot: bigint; prioritizationFee: bigint }>> {
    let params: unknown[] = [];
    if (addresses !== undefined) {
      if (!Array.isArray(addresses)) {
        throw new SolanaRpcError("getRecentPrioritizationFees addresses must be an array");
      }
      if (addresses.length > 128) {
        throw new SolanaRpcError(
          `getRecentPrioritizationFees supports at most 128 addresses, got ${addresses.length}`,
        );
      }
      const canonical = addresses.map((address) => requirePubkey(address, "address"));
      if (canonical.length > 0) params = [canonical];
    }
    const result = await this.request<
      Array<{ slot?: number | string; prioritizationFee?: number | string }>
    >("getRecentPrioritizationFees", params);
    if (!Array.isArray(result)) {
      throw new SolanaRpcError("getRecentPrioritizationFees returned a malformed result");
    }
    return result.map((entry) => ({
      slot: toBigInt(entry?.slot),
      prioritizationFee: toBigInt(entry?.prioritizationFee),
    }));
  }

  async getLatestBlockhash(
    commitment: SolanaCommitment = this.defaultCommitment,
  ): Promise<{ blockhash: string; lastValidBlockHeight: number }> {
    const result = await this.request<{
      value: { blockhash: string; lastValidBlockHeight: number };
    }>("getLatestBlockhash", [{ commitment }]);
    const blockhash = parseSolanaPubkey(result.value?.blockhash, { allowDefault: true });
    if (blockhash === null || !Number.isInteger(result.value?.lastValidBlockHeight)) {
      throw new SolanaRpcError("getLatestBlockhash returned a malformed result");
    }
    return { blockhash, lastValidBlockHeight: result.value.lastValidBlockHeight };
  }

  async getBalance(pubkey: string): Promise<bigint> {
    const result = await this.request<{ value: number | string }>("getBalance", [
      requirePubkey(pubkey, "pubkey"),
      { commitment: this.defaultCommitment },
    ]);
    return toBigInt(result.value);
  }

  async getAccountInfo(
    pubkey: string,
    options: { commitment?: SolanaCommitment; dataSlice?: { offset: number; length: number } } = {},
  ): Promise<SolanaRpcAccountInfo | null> {
    const config: Record<string, unknown> = {
      encoding: "base64",
      commitment: options.commitment ?? this.defaultCommitment,
    };
    if (options.dataSlice) config.dataSlice = options.dataSlice;
    const result = await this.request<{ value: RawAccountValue | null }>("getAccountInfo", [
      requirePubkey(pubkey, "pubkey"),
      config,
    ]);
    return decodeAccountValue(result.value);
  }

  async getAccountData(pubkey: string): Promise<Uint8Array | null> {
    const info = await this.getAccountInfo(pubkey);
    return info ? info.data : null;
  }

  async getMultipleAccountsInfo(
    pubkeys: readonly string[],
    options: { commitment?: SolanaCommitment } = {},
  ): Promise<Array<SolanaRpcAccountInfo | null>> {
    const results: Array<SolanaRpcAccountInfo | null> = [];
    for (let offset = 0; offset < pubkeys.length; offset += MAX_MULTIPLE_ACCOUNTS) {
      const chunk = pubkeys
        .slice(offset, offset + MAX_MULTIPLE_ACCOUNTS)
        .map((pubkey) => requirePubkey(pubkey, "pubkey"));
      const result = await this.request<{ value: Array<RawAccountValue | null> }>(
        "getMultipleAccounts",
        [chunk, { encoding: "base64", commitment: options.commitment ?? this.defaultCommitment }],
      );
      const values = Array.isArray(result.value) ? result.value : [];
      for (const value of values) results.push(decodeAccountValue(value));
    }
    return results;
  }

  async getMultipleAccountsData(pubkeys: readonly string[]): Promise<Array<Uint8Array | null>> {
    const infos = await this.getMultipleAccountsInfo(pubkeys);
    return infos.map((info) => (info ? info.data : null));
  }

  /**
   * Reads the on-chain Clock sysvar (`SysvarC1ock11111111111111111111111111111111`).
   * Layout: slot u64 (0..8), epoch_start_timestamp i64 (8..16), epoch u64 (16..24),
   * leader_schedule_epoch u64 (24..32), unix_timestamp i64 (32..40).
   */
  async getClockUnixTimestamp(): Promise<bigint> {
    const data = await this.getAccountData(SYSVAR_CLOCK_ID);
    if (data === null || data.length < 40) {
      throw new SolanaRpcError("Clock sysvar account is missing or malformed");
    }
    return readI64LE(data, 32);
  }

  /**
   * Inspects a deployed program and, when it is owned by the BPF Upgradeable
   * Loader, its `ProgramData` account to report whether the program is
   * immutable (`upgrade_authority_address == None`).
   */
  async inspectProgramImmutability(programId: string): Promise<ProgramImmutabilityReport> {
    const canonical = requirePubkey(programId, "programId");
    const programInfo = await this.getAccountInfo(canonical);
    if (programInfo === null) {
      return {
        programId: canonical,
        exists: false,
        executable: false,
        owner: null,
        programDataAddress: null,
        upgradeAuthority: null,
        isImmutable: false,
      };
    }
    if (programInfo.owner !== BPF_UPGRADEABLE_LOADER_ID) {
      if (
        programInfo.owner === BPF_LOADER_2_ID ||
        programInfo.owner === BPF_LOADER_DEPRECATED_ID ||
        programInfo.owner === NATIVE_LOADER_ID
      ) {
        // Native or legacy BPF loader programs cannot be upgraded by an authority.
        return {
          programId: canonical,
          exists: true,
          executable: programInfo.executable,
          owner: programInfo.owner,
          programDataAddress: null,
          upgradeAuthority: null,
          isImmutable: programInfo.executable,
        };
      }
      if (programInfo.owner === LOADER_V4_ID) {
        // LoaderV4State { slot: u64, authority_address_or_next_version: Pubkey, status: u32 }
        // where status: 0 = Retracted, 1 = Deployed, 2 = Finalized.
        if (programInfo.data.length < 44) {
          return {
            programId: canonical,
            exists: true,
            executable: programInfo.executable,
            owner: programInfo.owner,
            programDataAddress: null,
            upgradeAuthority: null,
            isImmutable: false,
          };
        }
        const status = readU32LE(programInfo.data, 40);
        if (status === 2) {
          return {
            programId: canonical,
            exists: true,
            executable: programInfo.executable,
            owner: programInfo.owner,
            programDataAddress: null,
            upgradeAuthority: null,
            isImmutable: programInfo.executable,
          };
        }
        return {
          programId: canonical,
          exists: true,
          executable: programInfo.executable,
          owner: programInfo.owner,
          programDataAddress: null,
          upgradeAuthority: bytesToPubkey(programInfo.data.subarray(8, 40)),
          isImmutable: false,
        };
      }
      // Fail closed for any unknown loader owner.
      return {
        programId: canonical,
        exists: true,
        executable: programInfo.executable,
        owner: programInfo.owner,
        programDataAddress: null,
        upgradeAuthority: null,
        isImmutable: false,
      };
    }

    let programDataAddress: string | null = null;
    if (programInfo.data.length >= 36 && readU32LE(programInfo.data, 0) === 2) {
      try {
        programDataAddress = bytesToPubkey(programInfo.data.subarray(4, 36));
      } catch {
        programDataAddress = null;
      }
    }
    if (programDataAddress === null) {
      programDataAddress = deriveProgramDataAddress(canonical);
    }

    const programDataInfo = await this.getAccountInfo(programDataAddress);
    if (
      programDataInfo === null ||
      programDataInfo.owner !== BPF_UPGRADEABLE_LOADER_ID ||
      programDataInfo.data.length < 13
    ) {
      return {
        programId: canonical,
        exists: true,
        executable: programInfo.executable,
        owner: programInfo.owner,
        programDataAddress,
        upgradeAuthority: null,
        isImmutable: false,
      };
    }
    const stateTag = readU32LE(programDataInfo.data, 0);
    if (stateTag !== 3) {
      throw new SolanaRpcError(
        `ProgramData account ${programDataAddress} has unexpected state tag ${stateTag}`,
      );
    }
    // UpgradeableLoaderState::ProgramData { slot: u64, upgrade_authority_address: Option<Pubkey> }
    const optionTag = programDataInfo.data[12];
    let upgradeAuthority: string | null = null;
    if (optionTag === 1) {
      if (programDataInfo.data.length < 45) {
        throw new SolanaRpcError(
          `ProgramData account ${programDataAddress} upgrade authority pubkey is truncated (${programDataInfo.data.length} < 45 bytes)`,
        );
      }
      upgradeAuthority = bytesToPubkey(programDataInfo.data.subarray(13, 45));
    } else if (optionTag !== 0) {
      throw new SolanaRpcError(`Invalid upgrade authority option tag: ${optionTag}`);
    }

    return {
      programId: canonical,
      exists: true,
      executable: programInfo.executable,
      owner: programInfo.owner,
      programDataAddress,
      upgradeAuthority,
      isImmutable: programInfo.executable && upgradeAuthority === null,
    };
  }

  /** Parses an 82-byte Classic SPL Token mint account. */
  async getSplMint(mint: string): Promise<SplMintInfo> {
    const canonical = requirePubkey(mint, "mint");
    const info = await this.getAccountInfo(canonical);
    if (info === null) throw new SolanaRpcError(`Mint account not found: ${canonical}`);
    if (info.owner !== SPL_TOKEN_PROGRAM_ID) {
      throw new SolanaRpcError(
        `Mint ${canonical} is owned by ${info.owner}, not the Classic SPL Token Program ${SPL_TOKEN_PROGRAM_ID}`,
      );
    }
    if (info.data.length < 82) {
      throw new SolanaRpcError(`Mint ${canonical} data is too short (${info.data.length} bytes)`);
    }
    const data = info.data;
    const mintAuthorityTag = readU32LE(data, 0);
    const freezeAuthorityTag = readU32LE(data, 46);
    return {
      mint: canonical,
      mintAuthority: mintAuthorityTag === 1 ? bytesToPubkey(data.subarray(4, 36)) : null,
      supply: readU64LE(data, 36),
      decimals: data[44],
      isInitialized: data[45] === 1,
      freezeAuthority: freezeAuthorityTag === 1 ? bytesToPubkey(data.subarray(50, 82)) : null,
    };
  }

  /**
   * Lists Classic SPL Token accounts owned by `owner` (optionally filtered by
   * mint) and returns their raw balances. Token-2022 accounts are rejected.
   */
  async getSplTokenAccountsByOwner(
    owner: string,
    mint?: string,
  ): Promise<SplTokenAccountBalance[]> {
    const canonicalOwner = requirePubkey(owner, "owner");
    const filter = mint ? { mint: requirePubkey(mint, "mint") } : { programId: SPL_TOKEN_PROGRAM_ID };
    const result = await this.request<{
      value: Array<{ pubkey: string; account: RawAccountValue }>;
    }>("getTokenAccountsByOwner", [
      canonicalOwner,
      filter,
      { encoding: "base64", commitment: this.defaultCommitment },
    ]);
    const balances: SplTokenAccountBalance[] = [];
    for (const entry of result.value ?? []) {
      const info = decodeAccountValue(entry.account);
      if (info === null) continue;
      if (info.owner !== SPL_TOKEN_PROGRAM_ID) continue;
      if (info.data.length < 165) continue;
      // Classic SPL Token `Account.state`: 0 = Uninitialized, 1 = Initialized, 2 = Frozen.
      if (info.data[108] !== 1) continue;
      const accountOwner = bytesToPubkey(info.data.subarray(32, 64));
      if (accountOwner !== canonicalOwner) continue;
      balances.push({
        tokenAccount: requirePubkey(entry.pubkey, "token account"),
        owner: accountOwner,
        mint: bytesToPubkey(info.data.subarray(0, 32)),
        amount: readU64LE(info.data, 64),
      });
    }
    return balances;
  }

  /** Reads the mint decimals plus the owner's aggregated Classic SPL token balance. */
  async getSplMintAndBalance(mint: string, owner: string): Promise<SplMintAndBalance> {
    const mintInfo = await this.getSplMint(mint);
    const accounts = (await this.getSplTokenAccountsByOwner(owner, mintInfo.mint)).filter(
      (account) => account.mint === mintInfo.mint,
    );
    let totalAmount = 0n;
    for (const account of accounts) totalAmount += account.amount;
    return {
      mint: mintInfo.mint,
      decimals: mintInfo.decimals,
      accounts,
      totalAmount,
    };
  }

  /**
   * Lists recent Core (`OBBET1v1`) or Pool (`OBPOOLv1`) markets with a 168-byte
   * header slice so public RPCs never download full accounts (which would
   * penalise `getProgramAccounts` and leak `PoolPositionAccount`s).
   */
  async listRecentMarkets(programId: string, kind: "core"): Promise<SolanaBetMarketSummary[]>;
  async listRecentMarkets(programId: string, kind: "pool"): Promise<SolanaPoolMarketSummary[]>;
  async listRecentMarkets(
    programId: string,
    kind: "core" | "pool",
  ): Promise<Array<SolanaBetMarketSummary | SolanaPoolMarketSummary>>;
  async listRecentMarkets(
    programId: string,
    kind: "core" | "pool",
  ): Promise<Array<SolanaBetMarketSummary | SolanaPoolMarketSummary>> {
    const canonical = requirePubkey(programId, "programId");
    const discriminator = kind === "core" ? BET_DISCRIMINATOR : POOL_DISCRIMINATOR;
    const rawResult = await this.request<
      | Array<{ pubkey: string; account: RawAccountValue }>
      | { value?: Array<{ pubkey: string; account: RawAccountValue }> }
    >("getProgramAccounts", [
      canonical,
      {
        encoding: "base64",
        commitment: this.defaultCommitment,
        filters: [{ memcmp: { offset: 0, bytes: encodeBase58(discriminator) } }],
        dataSlice: { offset: 0, length: MARKET_EXPLORER_SLICE_LENGTH },
      },
    ]);
    const entries = Array.isArray(rawResult) ? rawResult : (rawResult?.value ?? []);
    const markets: Array<SolanaBetMarketSummary | SolanaPoolMarketSummary> = [];
    for (const entry of entries) {
      const info = decodeAccountValue(entry.account);
      if (info === null) continue;
      if (info.data.length < 167) continue;
      const address = parseSolanaPubkey(entry.pubkey, { allowDefault: true });
      if (address === null) continue;
      markets.push(kind === "core" ? decodeBetSummary(address, info.data) : decodePoolSummary(address, info.data));
    }
    return markets;
  }

  async getBetAccount(
    betPda: string,
    expectedProgramId?: string,
  ): Promise<BetAccountData | null> {
    const info = await this.getAccountInfo(betPda);
    if (info === null || isUninitializedPdaAccount(info)) return null;
    if (expectedProgramId === undefined) {
      if (isTombstonedMarketData(info.data)) return null;
      return decodeBetAccount(info.data);
    }

    const program = requirePubkey(expectedProgramId, "expectedProgramId");
    if (info.owner !== program) {
      throw new SolanaRpcError(
        `Account ${betPda} is owned by ${info.owner}, expected OpenBet program ${program}`,
      );
    }
    if (isTombstonedMarketData(info.data)) return null;
    const bet = decodeBetAccount(info.data);
    const canonicalPda = requirePubkey(betPda, "betPda");
    if (deriveBetPda(program, bet.maker, bet.betSeed) !== canonicalPda) {
      throw new SolanaRpcError(
        `BetAccount ${canonicalPda} is not the canonical PDA for maker ${bet.maker} and betSeed ${bet.betSeed}`,
      );
    }
    return bet;
  }

  /** Alias for `getBetAccount` used by tombstone-aware callers. */
  async fetchBetAccount(
    betPda: string,
    expectedProgramId?: string,
  ): Promise<BetAccountData | null> {
    return this.getBetAccount(betPda, expectedProgramId);
  }

  async getPoolAccount(
    poolPda: string,
    expectedProgramId?: string,
  ): Promise<PoolAccountData | null> {
    const info = await this.getAccountInfo(poolPda);
    if (info === null || isUninitializedPdaAccount(info)) return null;
    if (expectedProgramId === undefined) {
      if (isTombstonedMarketData(info.data)) return null;
      return decodePoolAccount(info.data);
    }

    const program = requirePubkey(expectedProgramId, "expectedProgramId");
    if (info.owner !== program) {
      throw new SolanaRpcError(
        `Account ${poolPda} is owned by ${info.owner}, expected OpenBet program ${program}`,
      );
    }
    if (isTombstonedMarketData(info.data)) return null;
    const pool = decodePoolAccount(info.data);
    const canonicalPda = requirePubkey(poolPda, "poolPda");
    if (derivePoolPda(program, pool.creator, pool.poolSeed) !== canonicalPda) {
      throw new SolanaRpcError(
        `PoolAccount ${canonicalPda} is not the canonical PDA for creator ${pool.creator} and poolSeed ${pool.poolSeed}`,
      );
    }
    return pool;
  }

  /** Alias for `getPoolAccount` used by tombstone-aware callers. */
  async fetchPoolAccount(
    poolPda: string,
    expectedProgramId?: string,
  ): Promise<PoolAccountData | null> {
    return this.getPoolAccount(poolPda, expectedProgramId);
  }

  /**
   * Inspects a market PDA for a 9-byte `*b"OBCLOSED"` tombstone so detail views
   * can render a clean "Closed & Rent Reclaimed" state instead of failing.
   */
  async fetchMarketTombstone(address: string): Promise<SolanaMarketTombstone | null> {
    const canonical = requirePubkey(address, "address");
    const info = await this.getAccountInfo(canonical);
    if (info === null || isUninitializedPdaAccount(info)) return null;
    const tombstone = decodeClosedMarketTombstone(info.data);
    if (tombstone === null) return null;
    return {
      tombstoned: true,
      marketKind: tombstone.marketKind as 1 | 2 | 3,
      kindName: tombstone.kindName,
    };
  }

  /** Reads a v1.2 `OrderAccount` PDA; tombstoned or uninitialized PDAs return `null`. */
  async fetchOrderAccount(
    orderPda: string,
    expectedProgramId?: string,
  ): Promise<OrderAccountData | null> {
    const canonicalPda = requirePubkey(orderPda, "orderPda");
    const info = await this.getAccountInfo(canonicalPda);
    if (info === null || isUninitializedPdaAccount(info)) return null;
    if (expectedProgramId === undefined) {
      if (isTombstonedMarketData(info.data)) return null;
      return decodeOrderAccount(info.data);
    }

    const program = requirePubkey(expectedProgramId, "expectedProgramId");
    if (info.owner !== program) {
      throw new SolanaRpcError(
        `Account ${canonicalPda} is owned by ${info.owner}, expected OpenBet program ${program}`,
      );
    }
    if (isTombstonedMarketData(info.data)) return null;
    const order = decodeOrderAccount(info.data);
    if (deriveOrderPda(program, order.maker, order.orderSeed).address !== canonicalPda) {
      throw new SolanaRpcError(
        `OrderAccount ${canonicalPda} is not the canonical PDA for maker ${order.maker} and orderSeed ${order.orderSeed}`,
      );
    }
    return order;
  }

  /** Alias for `fetchOrderAccount` mirroring `getBetAccount`/`getPoolAccount`. */
  async getOrderAccount(
    orderPda: string,
    expectedProgramId?: string,
  ): Promise<OrderAccountData | null> {
    return this.fetchOrderAccount(orderPda, expectedProgramId);
  }

  /** Reads a v1.2 `OrderFillAccount` PDA, or `null` when closed/uninitialized. */
  async fetchOrderFillAccount(
    orderFillPda: string,
    expectedProgramId?: string,
  ): Promise<OrderFillAccountData | null> {
    const canonicalPda = requirePubkey(orderFillPda, "orderFillPda");
    const info = await this.getAccountInfo(canonicalPda);
    if (info === null || isUninitializedPdaAccount(info)) return null;
    if (expectedProgramId === undefined) return decodeOrderFillAccount(info.data);

    const program = requirePubkey(expectedProgramId, "expectedProgramId");
    if (info.owner !== program) {
      throw new SolanaRpcError(
        `Account ${canonicalPda} is owned by ${info.owner}, expected OpenBet program ${program}`,
      );
    }
    const fill = decodeOrderFillAccount(info.data);
    if (deriveOrderFillPda(program, fill.order, fill.filler).address !== canonicalPda) {
      throw new SolanaRpcError(
        `OrderFillAccount ${canonicalPda} is not the canonical PDA for order ${fill.order} and filler ${fill.filler}`,
      );
    }
    return fill;
  }

  async getPoolPositionAccount(
    programId: string,
    poolPda: string,
    bettor: string,
  ): Promise<PoolPositionAccountData | null> {
    const program = requirePubkey(programId, "programId");
    const positionPda = derivePositionPda(program, poolPda, bettor);
    const info = await this.getAccountInfo(positionPda);
    if (info === null || isUninitializedPdaAccount(info)) return null;
    if (info.owner !== program) {
      throw new SolanaRpcError(
        `Account ${positionPda} is owned by ${info.owner}, expected OpenBet program ${program}`,
      );
    }
    return decodePoolPositionAccount(info.data);
  }

  async getWitnessSetAccount(
    witnessSetPda: string,
    expectedProgramId?: string,
  ): Promise<WitnessSetAccountData | null> {
    const info = await this.getAccountInfo(witnessSetPda);
    if (info === null || isUninitializedPdaAccount(info)) return null;
    if (expectedProgramId === undefined) return decodeWitnessSetAccount(info.data);

    const program = requirePubkey(expectedProgramId, "expectedProgramId");
    if (info.owner !== program) {
      throw new SolanaRpcError(
        `Account ${witnessSetPda} is owned by ${info.owner}, expected OpenBet program ${program}`,
      );
    }
    const witnessSet = decodeWitnessSetAccount(info.data);
    const canonicalPda = requirePubkey(witnessSetPda, "witnessSetPda");
    if (deriveWitnessSetPda(program, witnessSet.creator, witnessSet.setSeed) !== canonicalPda) {
      throw new SolanaRpcError(
        `WitnessSetAccount ${canonicalPda} is not the canonical PDA for creator ${witnessSet.creator} and setSeed ${witnessSet.setSeed}`,
      );
    }
    return witnessSet;
  }

  async getVoteTallyAccount(
    programId: string,
    marketPda: string,
    outcome: number,
  ): Promise<VoteTallyAccountData | null> {
    const program = requirePubkey(programId, "programId");
    const tallyPda = deriveTallyPda(program, marketPda, outcome);
    const info = await this.getAccountInfo(tallyPda);
    if (info === null || isUninitializedPdaAccount(info)) return null;
    if (info.owner !== program) {
      throw new SolanaRpcError(
        `Account ${tallyPda} is owned by ${info.owner}, expected OpenBet program ${program}`,
      );
    }
    return decodeVoteTallyAccount(info.data);
  }

  /**
   * Reads an `OptimisticStateAccount` PDA at `["optimistic", market_pda]`.
   * Pre-funded 0-byte System-owned PDAs return `null`; foreign owners and
   * non-`OBOPTIv1` discriminators are rejected.
   */
  async fetchOptimisticState(
    programId: string,
    marketPda: string,
  ): Promise<OptimisticStateAccountData | null> {
    const program = requirePubkey(programId, "programId");
    const market = requirePubkey(marketPda, "marketPda");
    const statePda = deriveOptimisticStatePda(program, market);
    const info = await this.getAccountInfo(statePda);
    if (info === null || isUninitializedPdaAccount(info)) return null;
    if (info.owner !== program) {
      throw new SolanaRpcError(
        `Account ${statePda} is owned by ${info.owner}, expected OpenBet program ${program}`,
      );
    }
    return decodeOptimisticStateAccount(info.data);
  }

  /**
   * Reads an `OptimisticTallyAccount` PDA at
   * `["opt_tally", market_pda, &[ruling_outcome, refund_both_bonds]]`.
   * Pre-funded 0-byte System-owned PDAs return `null`.
   */
  async fetchOptimisticTally(
    programId: string,
    marketPda: string,
    rulingOutcome: number,
    refundBothBonds: boolean,
  ): Promise<OptimisticTallyAccountData | null> {
    const program = requirePubkey(programId, "programId");
    const market = requirePubkey(marketPda, "marketPda");
    const tallyPda = deriveOptimisticTallyPda(program, market, rulingOutcome, refundBothBonds);
    const info = await this.getAccountInfo(tallyPda);
    if (info === null || isUninitializedPdaAccount(info)) return null;
    if (info.owner !== program) {
      throw new SolanaRpcError(
        `Account ${tallyPda} is owned by ${info.owner}, expected OpenBet program ${program}`,
      );
    }
    return decodeOptimisticTallyAccount(info.data);
  }

  private async getProgramAccountsEntries(
    programId: string,
    filters: ReadonlyArray<{ readonly memcmp: { readonly offset: number; readonly bytes: string } }>,
    dataSliceLength: number,
  ): Promise<Array<{ pubkey: string; account: SolanaRpcAccountInfo | null }>> {
    const rawResult = await this.request<
      | Array<{ pubkey: string; account: RawAccountValue }>
      | { value?: Array<{ pubkey: string; account: RawAccountValue }> }
    >("getProgramAccounts", [
      programId,
      {
        encoding: "base64",
        commitment: this.defaultCommitment,
        filters,
        dataSlice: { offset: 0, length: dataSliceLength },
      },
    ]);
    const entries = Array.isArray(rawResult) ? rawResult : (rawResult?.value ?? []);
    const results: Array<{ pubkey: string; account: SolanaRpcAccountInfo | null }> = [];
    for (const entry of entries) {
      if (typeof entry?.pubkey !== "string") continue;
      const address = parseSolanaPubkey(entry.pubkey, { allowDefault: true });
      if (address === null) continue;
      results.push({ pubkey: address, account: decodeAccountValue(entry.account) });
    }
    return results;
  }

  private async listDecodedAccounts<T>(
    programId: string,
    discriminator: Uint8Array,
    dataSliceLength: number,
    decode: (data: Uint8Array) => T,
    extraFilters: ReadonlyArray<{
      readonly memcmp: { readonly offset: number; readonly bytes: string };
    }> = [],
  ): Promise<SolanaUserAccount<T>[]> {
    const program = requirePubkey(programId, "programId");
    const entries = await this.getProgramAccountsEntries(
      program,
      [{ memcmp: { offset: 0, bytes: encodeBase58(discriminator) } }, ...extraFilters],
      dataSliceLength,
    );
    const accounts: SolanaUserAccount<T>[] = [];
    for (const entry of entries) {
      if (entry.account === null) continue;
      // Never crash on a 9-byte OBCLOSED tombstone even if an RPC ignores filters.
      if (isTombstonedMarketData(entry.account.data)) continue;
      try {
        accounts.push({ address: entry.pubkey, account: decode(entry.account.data) });
      } catch {
        // Ignore malformed accounts so one bad entry cannot break listings.
      }
    }
    return accounts;
  }

  async listBetAccounts(programId: string): Promise<SolanaUserAccount<BetAccountData>[]> {
    return this.listDecodedAccounts(
      programId,
      BET_DISCRIMINATOR,
      BET_ACCOUNT_LEN,
      decodeBetAccount,
    );
  }

  /**
   * Lists every active `PoolAccount`, accepting legacy 1015-byte, v1.2
   * 1023-byte (with `claimed_eligible_stake` tail), and Borsh-sized accounts.
   */
  async listPoolAccounts(programId: string): Promise<SolanaUserAccount<PoolAccountData>[]> {
    return this.listDecodedAccounts(
      programId,
      POOL_DISCRIMINATOR,
      POOL_ACCOUNT_LEN,
      decodePoolAccount,
    );
  }

  async listOrderAccounts(programId: string): Promise<SolanaUserAccount<OrderAccountData>[]> {
    return this.listDecodedAccounts(
      programId,
      ORDER_DISCRIMINATOR,
      ORDER_ACCOUNT_LEN,
      decodeOrderAccount,
    );
  }

  async listOrderFillAccountsForFiller(
    programId: string,
    filler: string,
  ): Promise<SolanaUserAccount<OrderFillAccountData>[]> {
    const canonicalFiller = requirePubkey(filler, "filler");
    return this.listDecodedAccounts(
      programId,
      ORDER_FILL_DISCRIMINATOR,
      ORDER_FILL_ACCOUNT_LEN,
      decodeOrderFillAccount,
      [{ memcmp: { offset: 42, bytes: encodeBase58(pubkeyToBytes(canonicalFiller)) } }],
    );
  }

  async listOrderFillAccountsForOrder(
    programId: string,
    orderPda: string,
  ): Promise<SolanaUserAccount<OrderFillAccountData>[]> {
    const canonicalOrder = requirePubkey(orderPda, "orderPda");
    return this.listDecodedAccounts(
      programId,
      ORDER_FILL_DISCRIMINATOR,
      ORDER_FILL_ACCOUNT_LEN,
      decodeOrderFillAccount,
      [{ memcmp: { offset: 10, bytes: encodeBase58(pubkeyToBytes(canonicalOrder)) } }],
    );
  }

  /**
   * Lists all live markets (bets, pools, orders) plus any 9-byte `OBCLOSED`
   * tombstones. Tombstoned accounts are never passed to Borsh decoders.
   */
  async listProgramMarkets(programId: string): Promise<SolanaProgramMarkets> {
    const program = requirePubkey(programId, "programId");
    const [bets, pools, orders, tombstoneEntries] = await Promise.all([
      this.listBetAccounts(program),
      this.listPoolAccounts(program),
      this.listOrderAccounts(program),
      this.getProgramAccountsEntries(
        program,
        [
          {
            memcmp: {
              offset: 0,
              bytes: encodeBase58(CLOSED_MARKET_DISCRIMINATOR),
            },
          },
        ],
        CLOSED_MARKET_TOMBSTONE_LEN,
      ),
    ]);
    const tombstones: SolanaProgramMarketTombstone[] = [];
    for (const entry of tombstoneEntries) {
      if (entry.account === null) continue;
      const parsed = decodeClosedMarketTombstone(entry.account.data);
      if (parsed === null) continue;
      tombstones.push({
        address: entry.pubkey,
        marketKind: parsed.marketKind as 1 | 2 | 3,
        kindName: parsed.kindName,
      });
    }
    return { bets, pools, orders, tombstones };
  }

  /**
   * Lists every account tied to a wallet via bounded `getProgramAccounts`
   * `memcmp` filters: pool positions, witness/arbiter tallies, optimistic
   * proposals/challenges, bet maker/taker roles, and created pools. If the RPC
   * endpoint rejects `getProgramAccounts` (for example public mainnet rate
   * limits), returns the partial result with `rpcLimited: true` instead of
   * throwing.
   */
  async listUserPositionsAndDuties(
    programId: string,
    walletPubkey: string,
  ): Promise<SolanaUserPositionsAndDuties> {
    const program = requirePubkey(programId, "programId");
    const wallet = requirePubkey(walletPubkey, "walletPubkey");
    const walletFilter = encodeBase58(pubkeyToBytes(wallet));
    const result: {
      poolPositions: SolanaUserAccount<PoolPositionAccountData>[];
      voteTallies: SolanaUserAccount<VoteTallyAccountData>[];
      optimisticTallies: SolanaUserAccount<OptimisticTallyAccountData>[];
      optimisticStates: SolanaUserAccount<OptimisticStateAccountData>[];
      bets: SolanaUserAccount<BetAccountData>[];
      pools: SolanaUserAccount<PoolAccountData>[];
      orders: SolanaUserAccount<OrderAccountData>[];
      orderFills: SolanaUserAccount<OrderFillAccountData>[];
      rpcLimited: boolean;
    } = {
      poolPositions: [],
      voteTallies: [],
      optimisticTallies: [],
      optimisticStates: [],
      bets: [],
      pools: [],
      orders: [],
      orderFills: [],
      rpcLimited: false,
    };

    const queryAccounts = async <T>(
      discriminator: Uint8Array,
      fieldOffset: number,
      dataSliceLength: number,
      decode: (data: Uint8Array) => T,
      target: SolanaUserAccount<T>[],
      seen?: Set<string>,
    ): Promise<void> => {
      if (result.rpcLimited) return;
      try {
        const entries = await this.getProgramAccountsEntries(
          program,
          [
            { memcmp: { offset: 0, bytes: encodeBase58(discriminator) } },
            { memcmp: { offset: fieldOffset, bytes: walletFilter } },
          ],
          dataSliceLength,
        );
        for (const entry of entries) {
          if (entry.account === null) continue;
          if (seen?.has(entry.pubkey)) continue;
          try {
            const account = decode(entry.account.data);
            seen?.add(entry.pubkey);
            target.push({ address: entry.pubkey, account });
          } catch {
            // Ignore malformed accounts so one bad entry cannot break duties.
          }
        }
      } catch {
        result.rpcLimited = true;
      }
    };

    await queryAccounts(
      POOL_POSITION_DISCRIMINATOR,
      42,
      POOL_POSITION_ACCOUNT_LEN,
      decodePoolPositionAccount,
      result.poolPositions,
    );
    await queryAccounts(
      VOTE_TALLY_DISCRIMINATOR,
      11,
      VOTE_TALLY_ACCOUNT_LEN,
      decodeVoteTallyAccount,
      result.voteTallies,
    );
    await queryAccounts(
      OPTIMISTIC_TALLY_DISCRIMINATOR,
      12,
      OPTIMISTIC_TALLY_ACCOUNT_LEN,
      decodeOptimisticTallyAccount,
      result.optimisticTallies,
    );
    const seenOptimisticStates = new Set<string>();
    await queryAccounts(
      OPTIMISTIC_STATE_DISCRIMINATOR,
      51,
      OPTIMISTIC_STATE_ACCOUNT_LEN,
      decodeOptimisticStateAccount,
      result.optimisticStates,
      seenOptimisticStates,
    );
    await queryAccounts(
      OPTIMISTIC_STATE_DISCRIMINATOR,
      83,
      OPTIMISTIC_STATE_ACCOUNT_LEN,
      decodeOptimisticStateAccount,
      result.optimisticStates,
      seenOptimisticStates,
    );
    const seenBets = new Set<string>();
    await queryAccounts(
      BET_DISCRIMINATOR,
      39,
      BET_ACCOUNT_LEN,
      decodeBetAccount,
      result.bets,
      seenBets,
    );
    await queryAccounts(
      BET_DISCRIMINATOR,
      71,
      BET_ACCOUNT_LEN,
      decodeBetAccount,
      result.bets,
      seenBets,
    );
    await queryAccounts(
      POOL_DISCRIMINATOR,
      39,
      POOL_ACCOUNT_LEN,
      decodePoolAccount,
      result.pools,
    );
    await queryAccounts(
      ORDER_FILL_DISCRIMINATOR,
      42,
      ORDER_FILL_ACCOUNT_LEN,
      decodeOrderFillAccount,
      result.orderFills,
    );
    await queryAccounts(
      ORDER_DISCRIMINATOR,
      43,
      ORDER_ACCOUNT_LEN,
      decodeOrderAccount,
      result.orders,
    );

    // Tombstone rent-reclaim discovery: a child PDA whose parent is already a
    // 9-byte OBCLOSED tombstone is immediately closable (CloseClaimedPosition /
    // CloseOrderFill / CloseVoteTally / CloseOptimisticTally).
    const activeParentAddresses = new Set<string>([
      ...result.bets.map((entry) => entry.address),
      ...result.pools.map((entry) => entry.address),
      ...result.orders.map((entry) => entry.address),
    ]);
    const candidateParents = new Set<string>();
    const addCandidateParent = (address: string) => {
      if (!activeParentAddresses.has(address)) candidateParents.add(address);
    };
    for (const entry of result.poolPositions) addCandidateParent(entry.account.pool);
    for (const entry of result.orderFills) addCandidateParent(entry.account.order);
    for (const entry of result.voteTallies) addCandidateParent(entry.account.market);
    for (const entry of result.optimisticTallies) addCandidateParent(entry.account.market);

    const tombstonesByParent = new Map<string, SolanaMarketTombstone>();
    const unknownParents = Array.from(candidateParents);
    if (!result.rpcLimited && unknownParents.length > 0) {
      let infos: Array<SolanaRpcAccountInfo | null> | null = null;
      try {
        infos = await this.getMultipleAccountsInfo(unknownParents);
      } catch {
        infos = null;
      }
      if (infos === null) {
        infos = await Promise.all(
          unknownParents.map(async (address) => {
            try {
              return await this.getAccountInfo(address);
            } catch {
              return null;
            }
          }),
        );
      }
      unknownParents.forEach((address, index) => {
        const info = infos?.[index] ?? null;
        if (info === null) return;
        const parsed = decodeClosedMarketTombstone(info.data);
        if (parsed === null) return;
        tombstonesByParent.set(address, {
          tombstoned: true,
          marketKind: parsed.marketKind as 1 | 2 | 3,
          kindName: parsed.kindName,
        });
      });
    }

    const immediatelyClosableAccounts: SolanaClosableChildAccount[] = [];
    const annotate = <T>(
      entry: SolanaUserAccount<T>,
      parent: string,
      kind: SolanaClosableChildKind,
      expectedMarketKind: number,
    ): SolanaUserAccount<T> => {
      const tombstone = tombstonesByParent.get(parent);
      if (tombstone === undefined || tombstone.marketKind !== expectedMarketKind) {
        return entry;
      }
      immediatelyClosableAccounts.push({
        kind,
        address: entry.address,
        parent,
        parentMarketKind: tombstone.marketKind,
        parentKindName: tombstone.kindName,
        account: entry.account as SolanaClosableChildAccount["account"],
      });
      return {
        ...entry,
        parentTombstoned: true,
        immediatelyClosable: true,
        rentReclaimable: true,
        parentTombstone: tombstone,
      };
    };

    return {
      poolPositions: result.poolPositions.map((entry) =>
        annotate(entry, entry.account.pool, "pool_position", MARKET_KIND_CODES.Pool),
      ),
      voteTallies: result.voteTallies.map((entry) =>
        annotate(
          entry,
          entry.account.market,
          "vote_tally",
          MARKET_KIND_CODES[entry.account.marketKind],
        ),
      ),
      optimisticTallies: result.optimisticTallies.map((entry) =>
        annotate(
          entry,
          entry.account.market,
          "optimistic_tally",
          MARKET_KIND_CODES[entry.account.marketKind],
        ),
      ),
      optimisticStates: result.optimisticStates,
      bets: result.bets,
      pools: result.pools,
      orders: result.orders,
      orderFills: result.orderFills.map((entry) =>
        annotate(entry, entry.account.order, "order_fill", MARKET_KIND_CODES.Order),
      ),
      immediatelyClosableAccounts,
      rpcLimited: result.rpcLimited,
    };
  }

  /**
   * Reads the current `PoolPositionAccount.total_stake` (0 when uninitialised).
   * `PlaceBet` uses this value as `expected_user_total_before` so a retried
   * blockhash can never double-stake.
   */
  async getPoolPositionTotalStake(
    programId: string,
    poolPda: string,
    bettor: string,
  ): Promise<bigint> {
    const position = await this.getPoolPositionAccount(programId, poolPda, bettor);
    return position ? position.totalStake : 0n;
  }

  async sendRawTransaction(
    transaction: Uint8Array | string,
    options: {
      skipPreflight?: boolean;
      preflightCommitment?: SolanaCommitment;
      maxRetries?: number;
    } = {},
  ): Promise<string> {
    const encoded = typeof transaction === "string" ? transaction : bytesToBase64(transaction);
    return this.request<string>("sendTransaction", [
      encoded,
      {
        encoding: "base64",
        skipPreflight: options.skipPreflight ?? false,
        preflightCommitment: options.preflightCommitment ?? this.defaultCommitment,
        maxRetries: options.maxRetries ?? 3,
      },
    ]);
  }

  async getSignatureStatuses(
    signatures: readonly string[],
    searchTransactionHistory = false,
  ): Promise<Array<SignatureStatus | null>> {
    const result = await this.request<{
      value: Array<{
        slot?: number;
        confirmations?: number | null;
        err?: unknown;
        confirmationStatus?: "processed" | "confirmed" | "finalized";
      } | null>;
    }>("getSignatureStatuses", [
      [...signatures],
      { searchTransactionHistory },
    ]);
    return (result.value ?? []).map((entry) => {
      if (!entry) return null;
      return {
        slot: entry.slot ?? 0,
        confirmations: entry.confirmations ?? null,
        err: entry.err ?? null,
        confirmationStatus: entry.confirmationStatus ?? null,
      };
    });
  }

  /**
   * Sends a signed legacy transaction and polls `getSignatureStatuses` until it
   * reaches `commitment` or the blockhash expires at `lastValidBlockHeight`.
   * Never re-signs: expiry raises `SolanaBlockhashExpiredError` so the caller
   * can re-read on-chain state (including `PoolPositionAccount.total_stake`).
   */
  async sendAndConfirmWithBlockhashExpiry(
    params: SendAndConfirmParams,
  ): Promise<SendAndConfirmResult> {
    const commitment = params.commitment ?? this.defaultCommitment;
    assertLastValidBlockHeight(params.lastValidBlockHeight);

    const signature = await this.sendRawTransaction(params.transaction, {
      preflightCommitment: commitment,
    });
    return this.confirmSignatureWithBlockhashExpiry({
      signature,
      lastValidBlockHeight: params.lastValidBlockHeight,
      commitment,
      ...(params.pollIntervalMs !== undefined ? { pollIntervalMs: params.pollIntervalMs } : {}),
      ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
      ...(params.track ? { track: params.track } : {}),
    });
  }

  /**
   * Polls `getSignatureStatuses` for an already-broadcast signature until it
   * reaches `commitment` or its blockhash expires at `lastValidBlockHeight`.
   * With `track`, the signature is reported to the global transaction tracker.
   */
  async confirmSignatureWithBlockhashExpiry(
    params: ConfirmSignatureParams,
  ): Promise<SendAndConfirmResult> {
    const { signature } = params;
    const commitment = params.commitment ?? this.defaultCommitment;
    const pollIntervalMs = params.pollIntervalMs ?? 500;
    const timeoutMs = params.timeoutMs ?? 90_000;
    assertLastValidBlockHeight(params.lastValidBlockHeight);

    const track = params.track;
    const trackId = track
      ? safelyTrack(() =>
          beginTrackedTx({
            family: "solana",
            hash: signature,
            cluster: track.cluster,
            explorerUrl: buildSolanaTxExplorerUrl(signature, track.cluster, this.url),
          }),
        )
      : undefined;
    try {
      const result = await this.pollSignatureConfirmation(
        signature,
        params.lastValidBlockHeight,
        commitment,
        pollIntervalMs,
        timeoutMs,
      );
      if (trackId) safelyTrack(() => settleTrackedTx(trackId, "success"));
      return result;
    } catch (error) {
      if (trackId) {
        safelyTrack(() =>
          settleTrackedTx(trackId, "failed", {
            failure: error instanceof SolanaTransactionError ? "reverted" : "unconfirmed",
          }),
        );
      }
      throw error;
    }
  }

  private async pollSignatureConfirmation(
    signature: string,
    lastValidBlockHeight: number,
    commitment: SolanaCommitment,
    pollIntervalMs: number,
    timeoutMs: number,
  ): Promise<SendAndConfirmResult> {
    const startedAt = Date.now();

    for (;;) {
      const [status] = await this.getSignatureStatuses([signature], false);
      if (status) {
        if (status.err !== null && status.err !== undefined) {
          throw new SolanaTransactionError(signature, JSON.stringify(status.err));
        }
        if (
          status.confirmationStatus !== null &&
          COMMITMENT_RANK[status.confirmationStatus] >= COMMITMENT_RANK[commitment]
        ) {
          return {
            signature,
            confirmationStatus: status.confirmationStatus,
            slot: status.slot || null,
          };
        }
      }

      // A transaction that already landed (processed/confirmed) can keep
      // climbing commitment levels past the blockhash height; expiry only
      // matters while the transaction is still unknown to the cluster.
      const landed = status !== null && status.err === null && status.confirmationStatus !== null;
      const blockHeight = await this.getBlockHeight();
      if (!landed && blockHeight > lastValidBlockHeight) {
        throw new SolanaBlockhashExpiredError(signature, lastValidBlockHeight, blockHeight);
      }
      if (Date.now() - startedAt > timeoutMs) {
        throw new SolanaRpcError(
          `Timed out after ${timeoutMs}ms waiting for transaction ${signature} to reach ${commitment}`,
        );
      }
      await sleep(pollIntervalMs);
    }
  }
}

function requirePubkey(value: string | null | undefined, label: string): string {
  const parsed = parseSolanaPubkey(value, { allowDefault: true });
  if (parsed === null) {
    throw new SolanaRpcError(`${label} is not a valid 32-byte Base58 public key: ${String(value)}`);
  }
  return parsed;
}

/** Functional wrapper around `SolanaRpcClient.fetchOptimisticState`. */
export function fetchOptimisticState(
  rpcClient: SolanaRpcClient,
  programId: string,
  marketPda: string,
): Promise<OptimisticStateAccountData | null> {
  return rpcClient.fetchOptimisticState(programId, marketPda);
}

/** Functional wrapper around `SolanaRpcClient.fetchOptimisticTally`. */
export function fetchOptimisticTally(
  rpcClient: SolanaRpcClient,
  programId: string,
  marketPda: string,
  rulingOutcome: number,
  refundBothBonds: boolean,
): Promise<OptimisticTallyAccountData | null> {
  return rpcClient.fetchOptimisticTally(programId, marketPda, rulingOutcome, refundBothBonds);
}

/** Functional wrapper around `SolanaRpcClient.listUserPositionsAndDuties`. */
export function listUserPositionsAndDuties(
  rpcClient: SolanaRpcClient,
  programId: string,
  walletPubkey: string,
): Promise<SolanaUserPositionsAndDuties> {
  return rpcClient.listUserPositionsAndDuties(programId, walletPubkey);
}

/** Functional wrapper around `SolanaRpcClient.fetchMarketTombstone`. */
export function fetchMarketTombstone(
  rpcClient: SolanaRpcClient,
  address: string,
): Promise<SolanaMarketTombstone | null> {
  return rpcClient.fetchMarketTombstone(address);
}

/** Functional wrapper around `SolanaRpcClient.fetchOrderAccount`. */
export function fetchOrderAccount(
  rpcClient: SolanaRpcClient,
  orderPda: string,
  expectedProgramId?: string,
): Promise<OrderAccountData | null> {
  return rpcClient.fetchOrderAccount(orderPda, expectedProgramId);
}

/** Functional wrapper around `SolanaRpcClient.fetchOrderFillAccount`. */
export function fetchOrderFillAccount(
  rpcClient: SolanaRpcClient,
  orderFillPda: string,
  expectedProgramId?: string,
): Promise<OrderFillAccountData | null> {
  return rpcClient.fetchOrderFillAccount(orderFillPda, expectedProgramId);
}

/** Functional wrapper around `SolanaRpcClient.listBetAccounts`. */
export function listBetAccounts(
  rpcClient: SolanaRpcClient,
  programId: string,
): Promise<SolanaUserAccount<BetAccountData>[]> {
  return rpcClient.listBetAccounts(programId);
}

/** Functional wrapper around `SolanaRpcClient.listPoolAccounts`. */
export function listPoolAccounts(
  rpcClient: SolanaRpcClient,
  programId: string,
): Promise<SolanaUserAccount<PoolAccountData>[]> {
  return rpcClient.listPoolAccounts(programId);
}

/** Functional wrapper around `SolanaRpcClient.listOrderAccounts`. */
export function listOrderAccounts(
  rpcClient: SolanaRpcClient,
  programId: string,
): Promise<SolanaUserAccount<OrderAccountData>[]> {
  return rpcClient.listOrderAccounts(programId);
}

/** Functional wrapper around `SolanaRpcClient.listOrderFillAccountsForFiller`. */
export function listOrderFillAccountsForFiller(
  rpcClient: SolanaRpcClient,
  programId: string,
  filler: string,
): Promise<SolanaUserAccount<OrderFillAccountData>[]> {
  return rpcClient.listOrderFillAccountsForFiller(programId, filler);
}

/** Functional wrapper around `SolanaRpcClient.listOrderFillAccountsForOrder`. */
export function listOrderFillAccountsForOrder(
  rpcClient: SolanaRpcClient,
  programId: string,
  orderPda: string,
): Promise<SolanaUserAccount<OrderFillAccountData>[]> {
  return rpcClient.listOrderFillAccountsForOrder(programId, orderPda);
}

/** Functional wrapper around `SolanaRpcClient.listProgramMarkets`. */
export function listProgramMarkets(
  rpcClient: SolanaRpcClient,
  programId: string,
): Promise<SolanaProgramMarkets> {
  return rpcClient.listProgramMarkets(programId);
}

function decodeBetSummary(address: string, data: Uint8Array): SolanaBetMarketSummary {
  const statusCode = data[11];
  const outcomeCode = data[12];
  const status = (Object.keys(BET_STATUS_CODES) as BetStatus[]).find(
    (key) => BET_STATUS_CODES[key] === statusCode,
  );
  const finalOutcome = (Object.keys(BET_OUTCOME_CODES) as BetOutcome[]).find(
    (key) => BET_OUTCOME_CODES[key] === outcomeCode,
  );
  if (status === undefined) {
    throw new SolanaRpcError(`BetAccount ${address} has unknown status code ${statusCode}`);
  }
  if (finalOutcome === undefined) {
    throw new SolanaRpcError(`BetAccount ${address} has unknown outcome code ${outcomeCode}`);
  }
  return {
    kind: "core",
    address,
    bump: data[8],
    authBump: data[9],
    vaultBump: data[10],
    status,
    finalOutcome,
    makerClaimed: data[13] === 1,
    takerClaimed: data[14] === 1,
    betSeed: readU64LE(data, 15),
    createdSlot: readU64LE(data, 23),
    createdAt: readI64LE(data, 31),
    maker: bytesToPubkey(data.subarray(39, 71)),
    taker: bytesToPubkey(data.subarray(71, 103)),
    mint: bytesToPubkey(data.subarray(103, 135)),
    vault: bytesToPubkey(data.subarray(135, 167)),
  };
}

function decodePoolSummary(address: string, data: Uint8Array): SolanaPoolMarketSummary {
  const statusCode = data[11];
  const status = (Object.keys(POOL_STATUS_CODES) as PoolStatus[]).find(
    (key) => POOL_STATUS_CODES[key] === statusCode,
  );
  if (status === undefined) {
    throw new SolanaRpcError(`PoolAccount ${address} has unknown status code ${statusCode}`);
  }
  return {
    kind: "pool",
    address,
    bump: data[8],
    authBump: data[9],
    vaultBump: data[10],
    status,
    numOutcomes: data[12],
    activeOutcomesCount: data[13],
    finalOutcome: data[14],
    poolSeed: readU64LE(data, 15),
    createdSlot: readU64LE(data, 23),
    createdAt: readI64LE(data, 31),
    creator: bytesToPubkey(data.subarray(39, 71)),
    mint: bytesToPubkey(data.subarray(71, 103)),
    vault: bytesToPubkey(data.subarray(103, 135)),
    gateSigner: bytesToPubkey(data.subarray(135, 167)),
  };
}
