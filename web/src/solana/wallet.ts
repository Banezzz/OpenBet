/**
 * Zero-dependency Solana wallet detection and signing helpers.
 *
 * Supports legacy injected providers (`window.solana`, `window.phantom.solana`,
 * `window.solflare`, `window.backpack.solana`) and genuine Solana Wallet
 * Standard v1.0 discovery (`wallet-standard:register-wallet`,
 * `wallet-standard:app-ready`, and `navigator.wallets`) without importing any
 * wallet-adapter or `@solana/web3.js` package.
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
  readonly isWalletStandard?: boolean;
  readonly walletName?: string;
  readonly icon?: string;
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
  readonly navigator?: { readonly wallets?: unknown };
  addEventListener?(type: string, listener: (event: Event) => void, options?: unknown): void;
  removeEventListener?(type: string, listener: (event: Event) => void, options?: unknown): void;
  dispatchEvent?(event: Event): boolean;
}

export interface WalletStandardAccount {
  readonly address?: string;
  readonly publicKey?: Uint8Array;
  readonly chains?: readonly string[];
  readonly features?: readonly string[];
}

export interface WalletStandardWallet {
  readonly version?: string;
  readonly name: string;
  readonly icon?: string;
  readonly chains?: readonly string[];
  readonly accounts?: readonly WalletStandardAccount[];
  readonly features: Readonly<Record<string, unknown>>;
}

export type SolanaWalletId =
  | "phantom"
  | "solflare"
  | "backpack"
  | "injected"
  | "generic"
  | "standard"
  | `standard:${string}`;

export interface DetectedSolanaWallet {
  readonly id: SolanaWalletId;
  readonly name: string;
  readonly provider: SolanaInjectedProvider;
  readonly isWalletStandard?: boolean;
  readonly icon?: string;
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSolanaChain(chain: unknown): chain is string {
  return typeof chain === "string" && chain.startsWith("solana:");
}

function featureMethod(
  wallet: WalletStandardWallet,
  featureName: string,
  methodName: string,
): ((...args: unknown[]) => unknown) | null {
  const features = wallet.features;
  if (!isRecord(features)) return null;
  const feature = features[featureName];
  if (!isRecord(feature)) return null;
  const method = feature[methodName];
  if (typeof method !== "function") return null;
  return (method as (...args: unknown[]) => unknown).bind(feature);
}

/** True for a Wallet Standard v1.0 wallet supporting connect plus Solana signing. */
export function isWalletStandardWallet(value: unknown): value is WalletStandardWallet {
  if (!isRecord(value)) return false;
  if (typeof value.name !== "string" || value.name.trim().length === 0) return false;
  if (!isRecord(value.features)) return false;
  const connect = value.features["standard:connect"];
  if (!isRecord(connect) || typeof connect.connect !== "function") return false;
  return (
    featureMethod(value as unknown as WalletStandardWallet, "solana:signMessage", "signMessage") !== null ||
    featureMethod(value as unknown as WalletStandardWallet, "solana:signTransaction", "signTransaction") !== null ||
    featureMethod(
      value as unknown as WalletStandardWallet,
      "solana:signAndSendTransaction",
      "signAndSendTransaction",
    ) !== null
  );
}

function toStandardAccounts(value: unknown): WalletStandardAccount[] {
  if (!Array.isArray(value)) return [];
  const accounts: WalletStandardAccount[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    if (Array.isArray(item.chains) && item.chains.length > 0) {
      if (!item.chains.some(isSolanaChain)) continue;
    }
    accounts.push(item as unknown as WalletStandardAccount);
  }
  return accounts;
}

function standardAccountAddress(account: WalletStandardAccount): string | null {
  if (typeof account.address === "string") {
    const parsed = parseSolanaPubkey(account.address);
    if (parsed !== null) return parsed;
  }
  const publicKey: unknown = account.publicKey;
  if (publicKey instanceof Uint8Array && publicKey.length === 32) {
    return encodeBase58(publicKey);
  }
  if (
    Array.isArray(publicKey) &&
    publicKey.length === 32 &&
    publicKey.every((byte) => typeof byte === "number")
  ) {
    return encodeBase58(new Uint8Array(publicKey as number[]));
  }
  return null;
}

function normalizeRequestedSolanaChain(options: unknown): string | null {
  if (!isRecord(options)) return null;
  if (typeof options.chain === "string" && isSolanaChain(options.chain.trim())) {
    return options.chain.trim();
  }
  if (typeof options.cluster === "string") {
    const cluster = options.cluster.trim().toLowerCase();
    if (cluster === "mainnet" || cluster === "mainnet-beta") return "solana:mainnet";
    if (cluster === "devnet") return "solana:devnet";
    if (cluster === "testnet") return "solana:testnet";
    if (cluster === "localnet") return "solana:localnet";
  }
  return null;
}

function standardAccountChain(
  wallet: WalletStandardWallet,
  account: WalletStandardAccount,
  options?: unknown,
): string {
  const requested = normalizeRequestedSolanaChain(options);
  if (requested !== null) {
    const accountChains = Array.isArray(account.chains) ? account.chains : [];
    const walletChains = Array.isArray(wallet.chains) ? wallet.chains : [];
    const exactMatch =
      accountChains.find((entry) => entry === requested) ??
      walletChains.find((entry) => entry === requested);
    if (exactMatch !== undefined) return exactMatch;
    if (requested === "solana:mainnet") {
      const betaMatch =
        accountChains.find((entry) => entry === "solana:mainnet-beta") ??
        walletChains.find((entry) => entry === "solana:mainnet-beta");
      if (betaMatch !== undefined) return betaMatch;
    }
    return requested;
  }
  const fromAccount = Array.isArray(account.chains)
    ? account.chains.find(isSolanaChain)
    : undefined;
  if (fromAccount !== undefined) return fromAccount;
  const fromWallet = Array.isArray(wallet.chains) ? wallet.chains.find(isSolanaChain) : undefined;
  return fromWallet ?? "solana:mainnet";
}

function extractTransactionPacket(transaction: unknown): Uint8Array {
  if (transaction instanceof Uint8Array) return transaction;
  if (isRecord(transaction) && typeof transaction.serialize === "function") {
    const bytes = normalizeTransactionPacket(
      (transaction.serialize as () => unknown).call(transaction),
    );
    if (bytes !== null) return bytes;
  }
  const direct = normalizeTransactionPacket(transaction);
  if (direct !== null) return direct;
  throw new SolanaWalletError(
    "Wallet transaction must be a Uint8Array or serialisable transaction",
  );
}

/**
 * Wraps a Solana Wallet Standard v1.0 wallet as a legacy-style
 * `SolanaInjectedProvider` adapter.
 */
export function createWalletStandardProviderAdapter(
  standardWallet: WalletStandardWallet,
): SolanaInjectedProvider {
  if (!isWalletStandardWallet(standardWallet)) {
    throw new SolanaWalletError(
      "Wallet Standard wallet must support standard:connect and at least one Solana signing feature",
    );
  }
  const wallet = standardWallet;
  const connectFeature = featureMethod(wallet, "standard:connect", "connect");
  if (connectFeature === null) {
    throw new SolanaWalletError("Wallet Standard wallet does not implement standard:connect");
  }
  let accounts: WalletStandardAccount[] = toStandardAccounts(wallet.accounts);

  const currentAccounts = (): WalletStandardAccount[] => accounts;
  const currentAddress = (): string | null => {
    for (const account of currentAccounts()) {
      const address = standardAccountAddress(account);
      if (address !== null) return address;
    }
    return null;
  };
  const currentAccount = (): WalletStandardAccount => {
    const account = currentAccounts()[0];
    if (account === undefined) {
      throw new SolanaWalletError("Wallet Standard wallet has no connected Solana account");
    }
    if (standardAccountAddress(account) === null) {
      throw new SolanaWalletError("Wallet Standard account did not expose a valid Base58 address");
    }
    return account;
  };

  const connect = async (options?: { onlyIfTrusted?: boolean }): Promise<unknown> => {
    const result = await connectFeature({ silent: options?.onlyIfTrusted });
    const returned = Array.isArray(result)
      ? result
      : isRecord(result)
        ? result.accounts
        : undefined;
    if (returned !== undefined) {
      accounts = toStandardAccounts(returned);
    } else if (accounts.length === 0) {
      accounts = toStandardAccounts(wallet.accounts);
    }
    const address = currentAddress();
    if (address === null) {
      throw new SolanaWalletError("Wallet connected but did not expose a valid Base58 public key");
    }
    return { publicKey: address };
  };

  const disconnect = async (): Promise<void> => {
    const disconnectFeature = featureMethod(wallet, "standard:disconnect", "disconnect");
    if (disconnectFeature !== null) await disconnectFeature();
    accounts = [];
  };

  const adapter: SolanaInjectedProvider = {
    isWalletStandard: true,
    walletName: wallet.name,
    ...(typeof wallet.icon === "string" && wallet.icon.length > 0 ? { icon: wallet.icon } : {}),
    get publicKey(): string | null {
      return currentAddress();
    },
    get isConnected(): boolean {
      return currentAccounts().length > 0;
    },
    connect,
    disconnect,
  };

  const signMessageFeature = featureMethod(wallet, "solana:signMessage", "signMessage");
  if (signMessageFeature !== null) {
    adapter.signMessage = async (message: Uint8Array) => {
      const account = currentAccount();
      const result = await signMessageFeature({ account, message });
      const entry = Array.isArray(result) ? result[0] : result;
      const candidate = isRecord(entry)
        ? "signature" in entry
          ? entry.signature
          : entry.signedMessage
        : entry;
      const signature = normalizeSignatureBytes(candidate);
      if (signature.length !== 64) {
        throw new SolanaWalletError(
          `Wallet signature must be 64 bytes, got ${signature.length}`,
        );
      }
      const publicKey = standardAccountAddress(account);
      if (publicKey === null) {
        throw new SolanaWalletError("Wallet Standard account did not expose a valid Base58 address");
      }
      return { signature, publicKey };
    };
  }

  const signTransactionFeature = featureMethod(wallet, "solana:signTransaction", "signTransaction");
  const signTransactionViaFeature = async (transaction: unknown) => {
    if (signTransactionFeature === null) {
      throw new SolanaWalletError("Wallet provider does not implement signTransaction()");
    }
    const account = currentAccount();
    const transactionBytes = extractTransactionPacket(transaction);
    const result = await signTransactionFeature({
      account,
      transaction: transactionBytes,
    });
    const entry = Array.isArray(result) ? result[0] : result;
    const signedRaw =
      isRecord(entry) && "signedTransaction" in entry ? entry.signedTransaction : entry;
    let signedBytes: Uint8Array | null = normalizeTransactionPacket(signedRaw);
    if (
      signedBytes === null &&
      isRecord(signedRaw) &&
      typeof signedRaw.serialize === "function"
    ) {
      signedBytes = normalizeTransactionPacket(
        (signedRaw.serialize as () => unknown).call(signedRaw),
      );
    }
    if (signedBytes === null) {
      throw new SolanaWalletError("Wallet returned an unsupported signed transaction payload");
    }
    const finalBytes = signedBytes;
    return { serialize: () => finalBytes };
  };

  if (signTransactionFeature !== null) {
    adapter.signTransaction = async (transaction: unknown) =>
      signTransactionViaFeature(transaction);
  }

  const signAndSendFeature = featureMethod(
    wallet,
    "solana:signAndSendTransaction",
    "signAndSendTransaction",
  );
  if (signAndSendFeature !== null) {
    adapter.signAndSendTransaction = async (transaction: unknown, options?: unknown) => {
      const account = currentAccount();
      const transactionBytes = extractTransactionPacket(transaction);
      const chain = standardAccountChain(wallet, account, options);
      const result = await signAndSendFeature({
        account,
        transaction: transactionBytes,
        chain,
      });
      const entry = Array.isArray(result) ? result[0] : result;
      const rawSignature =
        typeof entry === "string" || entry instanceof Uint8Array
          ? entry
          : isRecord(entry) && "signature" in entry
            ? entry.signature
            : undefined;
      if (typeof rawSignature === "string" || rawSignature instanceof Uint8Array) {
        return { signature: rawSignature };
      }
      if (
        Array.isArray(rawSignature) &&
        rawSignature.every((byte) => typeof byte === "number")
      ) {
        return { signature: new Uint8Array(rawSignature as number[]) };
      }
      throw new SolanaWalletError("Wallet returned an unsupported signature payload");
    };
  }

  return adapter;
}

function slugifyWalletName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

interface WalletStandardAppAPI {
  register(...wallets: readonly WalletStandardWallet[]): () => void;
  unregister(...wallets: readonly WalletStandardWallet[]): void;
  get(): readonly WalletStandardWallet[];
  on(
    event: "register" | "unregister",
    listener: (wallet: WalletStandardWallet) => void,
  ): () => void;
}

interface WalletStandardRegistry {
  readonly wallets: WalletStandardWallet[];
  readonly listeners: Set<() => void>;
  readonly registerListeners: Set<(wallet: WalletStandardWallet) => void>;
  readonly unregisterListeners: Set<(wallet: WalletStandardWallet) => void>;
  readonly api: WalletStandardAppAPI;
  installed: boolean;
  appReadyDispatched: boolean;
  notifying: boolean;
}

const walletStandardRegistries = new WeakMap<object, WalletStandardRegistry>();

function createWalletStandardEvent(type: string, detail: unknown): Event {
  if (typeof CustomEvent === "function") {
    return new CustomEvent(type, { detail });
  }
  const event = new Event(type);
  Object.defineProperty(event, "detail", { value: detail });
  return event;
}

function createWalletStandardRegistry(): WalletStandardRegistry {
  const wallets: WalletStandardWallet[] = [];
  const listeners = new Set<() => void>();
  const registerListeners = new Set<(wallet: WalletStandardWallet) => void>();
  const unregisterListeners = new Set<(wallet: WalletStandardWallet) => void>();
  let registry: WalletStandardRegistry;
  const notify = () => {
    if (registry.notifying) return;
    registry.notifying = true;
    try {
      for (const listener of Array.from(registry.listeners)) {
        try {
          listener();
        } catch {
          // Isolate consumer subscriber exceptions.
        }
      }
    } finally {
      registry.notifying = false;
    }
  };
  const api: WalletStandardAppAPI = {
    register(...incoming) {
      let changed = false;
      for (const wallet of incoming) {
        if (!isWalletStandardWallet(wallet)) continue;
        if (wallets.includes(wallet)) continue;
        wallets.push(wallet);
        changed = true;
        for (const listener of Array.from(registerListeners)) {
          try {
            listener(wallet);
          } catch {
            // Isolate listener exceptions.
          }
        }
      }
      if (changed) notify();
      return () => api.unregister(...incoming);
    },
    unregister(...outgoing) {
      let changed = false;
      for (const wallet of outgoing) {
        const index = wallets.indexOf(wallet);
        if (index < 0) continue;
        wallets.splice(index, 1);
        changed = true;
        for (const listener of Array.from(unregisterListeners)) {
          try {
            listener(wallet);
          } catch {
            // Isolate listener exceptions.
          }
        }
      }
      if (changed) notify();
    },
    get() {
      return wallets.slice();
    },
    on(event, listener) {
      const target = event === "register" ? registerListeners : unregisterListeners;
      target.add(listener);
      return () => {
        target.delete(listener);
      };
    },
  };
  registry = {
    wallets,
    listeners,
    registerListeners,
    unregisterListeners,
    api,
    installed: false,
    appReadyDispatched: false,
    notifying: false,
  };
  return registry;
}

function installWalletStandardDiscovery(
  registry: WalletStandardRegistry,
  win: SolanaWalletWindow | Window,
): void {
  const host = win as SolanaWalletWindow;
  if (!registry.installed) {
    registry.installed = true;
    if (typeof host.addEventListener === "function") {
      try {
        host.addEventListener("wallet-standard:register-wallet", (event: Event) => {
          const detail = (event as CustomEvent).detail;
          if (typeof detail === "function") {
            try {
              (detail as (api: WalletStandardAppAPI) => void)(registry.api);
            } catch {
              // Ignore malformed wallet callbacks.
            }
          } else if (isWalletStandardWallet(detail)) {
            registry.api.register(detail);
          }
        });
      } catch {
        // Ignore event listener registration failures on exotic hosts.
      }
    }
  }
  if (!registry.appReadyDispatched) {
    registry.appReadyDispatched = true;
    if (typeof host.dispatchEvent === "function") {
      try {
        host.dispatchEvent(createWalletStandardEvent("wallet-standard:app-ready", registry.api));
      } catch {
        // Ignore app-ready dispatch failures on exotic hosts.
      }
    }
  }
}

function getWalletStandardRegistry(
  win: SolanaWalletWindow | Window,
): WalletStandardRegistry {
  const key = win as unknown as object;
  let registry = walletStandardRegistries.get(key);
  if (registry === undefined) {
    registry = createWalletStandardRegistry();
    walletStandardRegistries.set(key, registry);
  }
  installWalletStandardDiscovery(registry, win);
  return registry;
}

function inspectNavigatorWallets(
  win: SolanaWalletWindow | Window | undefined,
): WalletStandardWallet[] {
  const host = win as
    | (SolanaWalletWindow & { readonly navigator?: { readonly wallets?: unknown } })
    | undefined;
  const hostNav = host?.navigator;
  const globalNav =
    typeof navigator !== "undefined"
      ? (navigator as unknown as { readonly wallets?: unknown })
      : undefined;
  const nav = hostNav?.wallets !== undefined ? hostNav : (globalNav ?? hostNav);
  const raw = nav?.wallets;
  if (!raw || (typeof raw !== "object" && typeof raw !== "function")) return [];
  const found: WalletStandardWallet[] = [];
  const collect = (value: unknown) => {
    if (Array.isArray(value)) {
      for (const item of value) {
        if (isWalletStandardWallet(item)) found.push(item);
      }
    } else if (isWalletStandardWallet(value)) {
      found.push(value);
    }
  };
  if (Array.isArray(raw)) {
    collect(raw);
  } else if (typeof (raw as { get?: unknown }).get === "function") {
    try {
      collect((raw as { get(): unknown }).get());
    } catch {
      // Ignore broken navigator.wallets getters.
    }
  }
  return found;
}

/**
 * Lists every Solana wallet available on the window: legacy injected providers
 * first, then deduplicated Wallet Standard v1.0 registrations.
 */
export function detectSolanaWallets(
  win: SolanaWalletWindow | Window | undefined = defaultWindow(),
): DetectedSolanaWallet[] {
  const host = win as SolanaWalletWindow | undefined;
  const detected: DetectedSolanaWallet[] = [];
  const seenProviders = new Set<SolanaInjectedProvider>();
  const seenNames = new Set<string>();
  const normalizedName = (name: string) => name.trim().toLowerCase();

  const consider = (id: SolanaWalletId, name: string, provider: unknown) => {
    if (!isProvider(provider) || seenProviders.has(provider)) return;
    seenProviders.add(provider);
    seenNames.add(normalizedName(name));
    if (provider.isPhantom === true) seenNames.add("phantom");
    if (provider.isSolflare === true) seenNames.add("solflare");
    if (provider.isBackpack === true) seenNames.add("backpack");
    detected.push({ id, name, provider });
  };

  if (host) {
    consider("phantom", "Phantom", host.phantom?.solana);
    consider("solflare", "Solflare", host.solflare);
    consider("backpack", "Backpack", host.backpack?.solana);
    consider("injected", "Browser Wallet", host.solana);
  }

  const registry = win ? getWalletStandardRegistry(win) : null;
  const standardCandidates: WalletStandardWallet[] = [
    ...(registry?.wallets ?? []),
    ...inspectNavigatorWallets(win),
  ];
  const seenStandard = new Set<WalletStandardWallet>();
  const usedStandardIds = new Set<string>();
  for (const wallet of standardCandidates) {
    if (!isWalletStandardWallet(wallet) || seenStandard.has(wallet)) continue;
    seenStandard.add(wallet);
    const nameKey = normalizedName(wallet.name);
    if (seenNames.has(nameKey)) continue;
    let provider: SolanaInjectedProvider;
    try {
      provider = createWalletStandardProviderAdapter(wallet);
    } catch {
      continue;
    }
    let id: SolanaWalletId;
    if (nameKey === "phantom") {
      id = "phantom";
    } else if (nameKey === "solflare") {
      id = "solflare";
    } else if (nameKey === "backpack") {
      id = "backpack";
    } else {
      const baseId = `standard:${slugifyWalletName(wallet.name) || "wallet"}` as const;
      id = baseId;
      let suffix = 2;
      while (usedStandardIds.has(id)) {
        id = `${baseId}-${suffix}`;
        suffix += 1;
      }
      usedStandardIds.add(id);
    }
    seenNames.add(nameKey);
    detected.push({
      id,
      name: wallet.name,
      provider,
      isWalletStandard: true,
      ...(typeof wallet.icon === "string" && wallet.icon.length > 0 ? { icon: wallet.icon } : {}),
    });
  }

  return detected;
}

/** Returns the highest-priority detected wallet, or `null` when none exists. */
export function detectSolanaWallet(
  win: SolanaWalletWindow | Window | undefined = defaultWindow(),
): DetectedSolanaWallet | null {
  return detectSolanaWallets(win)[0] ?? null;
}

/**
 * Subscribes to Solana wallet list changes, including late Wallet Standard
 * registrations dispatched after page load. Emits the initial list once.
 */
export function subscribeSolanaWallets(
  onChange: (wallets: DetectedSolanaWallet[]) => void,
  win: SolanaWalletWindow | Window | undefined = defaultWindow(),
): () => void {
  if (typeof onChange !== "function") {
    throw new SolanaWalletError("subscribeSolanaWallets requires a callback function");
  }
  if (!win || typeof win !== "object") {
    try {
      onChange(detectSolanaWallets(win));
    } catch {
      // Ignore subscriber exceptions during the initial notification.
    }
    return () => {};
  }
  const registry = getWalletStandardRegistry(win);
  const listener = () => {
    onChange(detectSolanaWallets(win));
  };
  registry.listeners.add(listener);
  try {
    onChange(detectSolanaWallets(win));
  } catch {
    // Ignore subscriber exceptions during the initial notification.
  }
  return () => {
    registry.listeners.delete(listener);
  };
}

function requireHttpUrl(value: string, label: string): URL {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new SolanaWalletError(`${label} must be a non-empty http(s) URL`);
  }
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new SolanaWalletError(`${label} must be a valid http(s) URL`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new SolanaWalletError(`${label} must use the http: or https: protocol`);
  }
  if (!url.hostname) {
    throw new SolanaWalletError(`${label} must include a hostname`);
  }
  if (url.username || url.password) {
    throw new SolanaWalletError(`${label} must not embed credentials`);
  }
  return url;
}

/**
 * Builds a Phantom or Solflare mobile browse deep link for `dappUrl`, with
 * strict `http:`/`https:` validation of both the dApp URL and optional ref.
 */
export function buildSolanaMobileDeepLink(
  wallet: "phantom" | "solflare",
  dappUrl: string,
  refOrigin?: string,
): string {
  if (wallet !== "phantom" && wallet !== "solflare") {
    throw new SolanaWalletError(`Unsupported Solana mobile wallet: ${String(wallet)}`);
  }
  requireHttpUrl(dappUrl, "dappUrl");
  const base =
    wallet === "phantom"
      ? "https://phantom.app/ul/browse/"
      : "https://solflare.com/ul/v1/browse/";
  const target = `${base}${encodeURIComponent(dappUrl.trim())}`;
  if (refOrigin === undefined) return target;
  requireHttpUrl(refOrigin, "refOrigin");
  return `${target}?ref=${encodeURIComponent(refOrigin.trim())}`;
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

function normalizeSignedTransactionPacket(response: unknown): Uint8Array {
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
  return normalizeSignedTransactionPacket(response);
}

export interface SignAndSendSolanaTransactionOptions {
  /** Optional raw-transaction broadcaster for sign-only Wallet Standard providers. */
  sendRawTransaction?: (rawTx: Uint8Array) => Promise<string>;
  [key: string]: unknown;
}

/**
 * Forwards a provider-specific transaction object to `signAndSendTransaction`
 * and normalises the returned signature to Base58. Sign-only providers without
 * `signAndSendTransaction` fall back to `signTransaction` + `sendRawTransaction`
 * when a broadcast callback is supplied; otherwise they fail explicitly instead
 * of returning an unbroadcast signature.
 */
export async function signAndSendSolanaTransaction<T = unknown>(
  provider: SolanaInjectedProvider,
  transaction: T,
  options?: SignAndSendSolanaTransactionOptions,
): Promise<string> {
  if (typeof provider.signAndSendTransaction !== "function") {
    const sendRawTransaction = options?.sendRawTransaction;
    if (
      typeof provider.signTransaction !== "function" ||
      typeof sendRawTransaction !== "function"
    ) {
      throw new SolanaWalletError(
        "Wallet provider does not implement signAndSendTransaction() and no broadcast callback was provided",
      );
    }
    const signable =
      transaction instanceof Uint8Array
        ? createLegacyWalletTransactionAdapter(transaction)
        : transaction;
    const response = await provider.signTransaction(signable);
    const signedPacket = normalizeSignedTransactionPacket(response);
    const signature = await sendRawTransaction(signedPacket);
    if (typeof signature !== "string" || parseSolanaSignature(signature) === null) {
      throw new SolanaWalletError(
        typeof signature === "string"
          ? `Broadcast returned a malformed Base58 signature: ${signature}`
          : "Broadcast returned an unsupported signature payload",
      );
    }
    return signature;
  }
  const payload =
    transaction instanceof Uint8Array
      ? createLegacyWalletTransactionAdapter(transaction)
      : transaction;
  let forwardedOptions: Record<string, unknown> | undefined;
  if (options) {
    const entries = Object.entries(options).filter(([key]) => key !== "sendRawTransaction");
    if (entries.length > 0) forwardedOptions = Object.fromEntries(entries);
  }
  const response = await provider.signAndSendTransaction(payload, forwardedOptions);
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

// Eagerly announce the Wallet Standard app-ready API in browser environments
// so wallets that loaded before this module register immediately.
if (typeof window !== "undefined") {
  try {
    getWalletStandardRegistry(window as unknown as Window);
  } catch {
    // Ignore exotic/non-DOM window shims.
  }
}
