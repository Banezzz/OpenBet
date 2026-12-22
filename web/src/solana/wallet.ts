/**
 * Zero-dependency injected Solana wallet detection and signing helpers.
 *
 * Supports `window.solana`, `window.phantom.solana`, `window.solflare`, and
 * `window.backpack.solana` without importing any wallet-adapter or
 * `@solana/web3.js` package.
 */

import { decodeBase58, encodeBase58, parseSolanaPubkey } from "./base58";
import { PACKET_DATA_SIZE, serializeLegacyTransactionPacket } from "./tx";

export interface SolanaWalletPublicKey {
  toBase58(): string;
  toString?(): string;
}

export interface SolanaInjectedProvider {
  readonly publicKey?: SolanaWalletPublicKey | string | null;
  readonly isPhantom?: boolean;
  readonly isSolflare?: boolean;
  readonly isBackpack?: boolean;
  readonly isConnected?: boolean;
  connect(options?: { onlyIfTrusted?: boolean }): Promise<unknown>;
  disconnect(): Promise<void>;
  signMessage?(
    message: Uint8Array,
    display?: "utf8" | "hex",
  ): Promise<{ signature: Uint8Array | string; publicKey?: SolanaWalletPublicKey | string } | Uint8Array>;
  signTransaction?(transaction: unknown): Promise<unknown>;
  signAndSendTransaction?(
    transaction: unknown,
    options?: unknown,
  ): Promise<{ signature: string | Uint8Array } | string>;
}

export interface SolanaWalletWindow {
  readonly solana?: SolanaInjectedProvider;
  readonly phantom?: { readonly solana?: SolanaInjectedProvider };
  readonly solflare?: SolanaInjectedProvider;
  readonly backpack?: { readonly solana?: SolanaInjectedProvider };
}

export type SolanaWalletId = "phantom" | "solflare" | "backpack" | "injected";

export interface DetectedSolanaWallet {
  readonly id: SolanaWalletId;
  readonly name: string;
  readonly provider: SolanaInjectedProvider;
}

export interface SignedSolanaMessage {
  readonly publicKey: string;
  readonly signature: Uint8Array;
  readonly signatureBase58: string;
}

export class SolanaWalletError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SolanaWalletError";
  }
}

function defaultWindow(): SolanaWalletWindow | undefined {
  if (typeof window === "undefined") return undefined;
  return window as unknown as SolanaWalletWindow;
}

function isProvider(value: unknown): value is SolanaInjectedProvider {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as SolanaInjectedProvider).connect === "function"
  );
}

/** Lists every injected Solana wallet present on the window, in display order. */
export function detectSolanaWallets(win: SolanaWalletWindow | undefined = defaultWindow()): DetectedSolanaWallet[] {
  if (!win) return [];
  const detected: DetectedSolanaWallet[] = [];
  const seen = new Set<SolanaInjectedProvider>();

  const consider = (id: SolanaWalletId, name: string, provider: unknown) => {
    if (!isProvider(provider) || seen.has(provider)) return;
    seen.add(provider);
    detected.push({ id, name, provider });
  };

  consider("phantom", "Phantom", win.phantom?.solana);
  consider("solflare", "Solflare", win.solflare);
  consider("backpack", "Backpack", win.backpack?.solana);
  consider("injected", "Browser Wallet", win.solana);

  return detected;
}

/** Returns the highest-priority injected wallet, or `null` when none exists. */
export function detectSolanaWallet(
  win: SolanaWalletWindow | undefined = defaultWindow(),
): DetectedSolanaWallet | null {
  return detectSolanaWallets(win)[0] ?? null;
}

/** Normalises a provider public key (object or Base58 string) to Base58, or `null`. */
export function normalizeWalletPublicKey(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  let base58: string;
  if (typeof value === "string") {
    base58 = value;
  } else if (typeof value === "object" && typeof (value as SolanaWalletPublicKey).toBase58 === "function") {
    base58 = (value as SolanaWalletPublicKey).toBase58();
  } else if (typeof value === "object" && typeof (value as { toString?: () => string }).toString === "function") {
    const rendered = (value as { toString(): string }).toString();
    if (rendered === "[object Object]") return null;
    base58 = rendered;
  } else {
    return null;
  }
  return parseSolanaPubkey(base58);
}

/** Reads the connected wallet's Base58 public key without prompting. */
export function getWalletPublicKey(provider: SolanaInjectedProvider): string | null {
  return normalizeWalletPublicKey(provider.publicKey);
}

/** Connects a wallet provider and returns its validated Base58 public key. */
export async function connectSolanaWallet(
  provider: SolanaInjectedProvider,
  options: { onlyIfTrusted?: boolean } = {},
): Promise<string> {
  if (!isProvider(provider)) {
    throw new SolanaWalletError("Wallet provider does not implement connect()");
  }
  const result = (await provider.connect(
    options.onlyIfTrusted === undefined ? undefined : { onlyIfTrusted: options.onlyIfTrusted },
  )) as { publicKey?: unknown } | undefined;
  const publicKey =
    normalizeWalletPublicKey(result?.publicKey) ?? normalizeWalletPublicKey(provider.publicKey);
  if (publicKey === null) {
    throw new SolanaWalletError("Wallet connected but did not expose a valid Base58 public key");
  }
  return publicKey;
}

export async function disconnectSolanaWallet(provider: SolanaInjectedProvider): Promise<void> {
  if (typeof provider.disconnect !== "function") return;
  await provider.disconnect();
}

function normalizeSignatureBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (Array.isArray(value)) return new Uint8Array(value as number[]);
  if (typeof value === "string") {
    // Some wallets return the 64-byte signature Base58-encoded.
    let bytes: Uint8Array;
    try {
      bytes = decodeBase58(value);
    } catch (error) {
      throw new SolanaWalletError((error as Error).message);
    }
    if (bytes.length !== 64) {
      throw new SolanaWalletError(`Wallet signature must be 64 bytes, got ${bytes.length}`);
    }
    return bytes;
  }
  throw new SolanaWalletError("Wallet returned an unsupported signature payload");
}

/**
 * Prompts the wallet to sign a UTF-8 message (the `Ed25519SigVerify` flow used
 * for witness votes, mutual resolve, pool invites, and gated pool entries).
 */
export async function signSolanaMessage(
  provider: SolanaInjectedProvider,
  message: string | Uint8Array,
  display: "utf8" | "hex" = "utf8",
): Promise<SignedSolanaMessage> {
  if (typeof provider.signMessage !== "function") {
    throw new SolanaWalletError("Wallet provider does not implement signMessage()");
  }
  const messageBytes = typeof message === "string" ? new TextEncoder().encode(message) : message;
  const response = await provider.signMessage(messageBytes, display);
  const rawSignature =
    response instanceof Uint8Array
      ? response
      : (response as { signature?: unknown })?.signature;
  const signature = normalizeSignatureBytes(rawSignature);
  if (signature.length !== 64) {
    throw new SolanaWalletError(`Wallet signature must be 64 bytes, got ${signature.length}`);
  }
  const responseKey =
    response instanceof Uint8Array ? undefined : (response as { publicKey?: unknown })?.publicKey;
  const publicKey =
    normalizeWalletPublicKey(responseKey) ??
    normalizeWalletPublicKey(provider.publicKey);
  if (publicKey === null) {
    throw new SolanaWalletError("Wallet did not expose a public key while signing");
  }
  return { publicKey, signature, signatureBase58: encodeBase58(signature) };
}

/**
 * Minimal `VersionedTransaction`-compatible shape expected by injected Solana
 * wallets (`Phantom`, `Solflare`, `Backpack`) for legacy transactions.
 */
export interface LegacyWalletTransactionAdapter {
  readonly version: "legacy";
  readonly signatures: Uint8Array[];
  serialize(): Uint8Array;
}

function decodeShortVecPrefix(packet: Uint8Array): { value: number; byteLength: number } {
  let value = 0;
  let shift = 0;
  for (let index = 0; index < packet.length && index < 3; index += 1) {
    const byte = packet[index];
    value |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { value, byteLength: index + 1 };
    shift += 7;
  }
  throw new SolanaWalletError("Unsigned transaction packet has a truncated shortvec signature count");
}

export function createLegacyWalletTransactionAdapter(
  unsignedPacket: Uint8Array,
  requiredSignatures = 1,
): LegacyWalletTransactionAdapter {
  if (!(unsignedPacket instanceof Uint8Array)) {
    throw new SolanaWalletError("Unsigned transaction packet must be a Uint8Array");
  }
  if (unsignedPacket.length === 0) {
    throw new SolanaWalletError("Unsigned transaction packet must not be empty");
  }
  if (unsignedPacket.length > PACKET_DATA_SIZE) {
    throw new SolanaWalletError(
      `Unsigned transaction packet is ${unsignedPacket.length} bytes, exceeding the ${PACKET_DATA_SIZE}-byte limit`,
    );
  }
  if (!Number.isInteger(requiredSignatures) || requiredSignatures < 0 || requiredSignatures > 255) {
    throw new SolanaWalletError(
      `requiredSignatures must be an integer in 0..=255, got: ${String(requiredSignatures)}`,
    );
  }
  const { value: sigCount, byteLength: shortVecByteLength } = decodeShortVecPrefix(unsignedPacket);
  if (sigCount !== requiredSignatures) {
    throw new SolanaWalletError(
      `Unsigned transaction packet declares ${sigCount} signatures but ${requiredSignatures} were required`,
    );
  }
  const signatureSectionLength = shortVecByteLength + 64 * sigCount;
  if (unsignedPacket.length <= signatureSectionLength) {
    throw new SolanaWalletError(
      "Unsigned transaction packet does not contain a serialized message after its signature section",
    );
  }
  const messageBytes = unsignedPacket.slice(signatureSectionLength);
  const signatures = Array.from({ length: sigCount }, (_, index) =>
    unsignedPacket.slice(shortVecByteLength + 64 * index, shortVecByteLength + 64 * (index + 1)),
  );
  return {
    version: "legacy",
    signatures,
    serialize: () => serializeLegacyTransactionPacket(messageBytes, signatures),
  };
}

function normalizeTransactionPacket(value: unknown): Uint8Array | null {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  return null;
}

/** Forwards a provider-specific transaction object to `signTransaction`. */
export async function signSolanaTransaction<T = unknown>(
  provider: SolanaInjectedProvider,
  transaction: T,
): Promise<unknown> {
  if (typeof provider.signTransaction !== "function") {
    throw new SolanaWalletError("Wallet provider does not implement signTransaction()");
  }
  return provider.signTransaction(transaction);
}

/**
 * Signs an unsigned legacy transaction packet through `signTransaction` using a
 * wallet-compatible adapter and extracts the signed packet bytes.
 */
export async function signLegacyTransactionPacket(
  provider: SolanaInjectedProvider,
  unsignedPacket: Uint8Array,
  requiredSignatures = 1,
): Promise<Uint8Array> {
  const response = await signSolanaTransaction(
    provider,
    createLegacyWalletTransactionAdapter(unsignedPacket, requiredSignatures),
  );
  let signedPacket: Uint8Array | null = null;
  if (response instanceof Uint8Array) {
    signedPacket = response;
  } else if (response && typeof (response as { serialize?: unknown }).serialize === "function") {
    signedPacket = normalizeTransactionPacket((response as { serialize(): unknown }).serialize());
  } else if (
    response &&
    (response as { rawTransaction?: unknown }).rawTransaction instanceof Uint8Array
  ) {
    signedPacket = (response as { rawTransaction: Uint8Array }).rawTransaction;
  }
  if (signedPacket === null) {
    throw new SolanaWalletError("Wallet returned an unsupported signed transaction payload");
  }
  if (signedPacket.length === 0 || signedPacket.length > PACKET_DATA_SIZE) {
    throw new SolanaWalletError(
      `Wallet returned a signed transaction packet with an invalid size: ${signedPacket.length}`,
    );
  }
  return signedPacket;
}

/**
 * Forwards a provider-specific transaction object to `signAndSendTransaction`
 * and normalises the returned signature to Base58.
 */
export async function signAndSendSolanaTransaction<T = unknown>(
  provider: SolanaInjectedProvider,
  transaction: T,
  options?: unknown,
): Promise<string> {
  if (typeof provider.signAndSendTransaction !== "function") {
    throw new SolanaWalletError("Wallet provider does not implement signAndSendTransaction()");
  }
  const payload =
    transaction instanceof Uint8Array
      ? createLegacyWalletTransactionAdapter(transaction)
      : transaction;
  const response = await provider.signAndSendTransaction(payload, options);
  if (typeof response === "string") {
    if (parseSolanaSignature(response) === null) {
      throw new SolanaWalletError(`Wallet returned a malformed Base58 signature: ${response}`);
    }
    return response;
  }
  const raw = (response as { signature?: unknown })?.signature;
  if (typeof raw === "string") {
    if (parseSolanaSignature(raw) === null) {
      throw new SolanaWalletError(`Wallet returned a malformed Base58 signature: ${raw}`);
    }
    return raw;
  }
  if (raw instanceof Uint8Array) {
    if (raw.length !== 64) {
      throw new SolanaWalletError(`Wallet signature must be 64 bytes, got ${raw.length}`);
    }
    return encodeBase58(raw);
  }
  throw new SolanaWalletError("Wallet returned an unsupported signature payload");
}

function parseSolanaSignature(value: string): string | null {
  try {
    const bytes = decodeBase58(value);
    return bytes.length === 64 ? value : null;
  } catch {
    return null;
  }
}
