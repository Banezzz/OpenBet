"use client";

import { QueryClient, QueryClientProvider, useQueryClient } from "@tanstack/react-query";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import type { Address, PublicClient, Transport } from "viem";
import {
  WagmiProvider,
  createConfig,
  http,
  injected,
  useAccount,
  useChainId,
  usePublicClient,
} from "wagmi";
import { coinbaseWallet, walletConnect } from "wagmi/connectors";

import {
  SUPPORTED_CHAINS,
  getChainRpcUrl,
  isSupportedChainId,
  type SupportedChainId,
} from "../config/chains";
import { readPublicEnv, type EnvRecord } from "../config/env";
import {
  resolveDeployment,
  type ChainContracts,
  type ResolvedDeployment,
  type RuntimeDeploymentOverrides,
} from "../config/deployments";
import {
  DEFAULT_LOCALE,
  getDictionary,
  isLocale,
  normalizeLocale,
  type Locale,
  type TranslationDictionary,
} from "../i18n";
import { parseAddressField } from "./guards";
import { SolanaProvider } from "./solana/SolanaProvider";

export { useSolana } from "./solana/SolanaProvider";
export type { ChainFamily } from "./solana/SolanaProvider";

const transports = Object.fromEntries(
  SUPPORTED_CHAINS.map((chain) => [chain.id, http(getChainRpcUrl(chain.id))]),
) as Record<SupportedChainId, Transport>;

/** wagmi connector id of the Coinbase Wallet / Smart Wallet connector. */
export const COINBASE_WALLET_CONNECTOR_ID = "coinbaseWalletSDK";

export function buildWagmiConnectors(env: EnvRecord = readPublicEnv()) {
  const projectId = (env.NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID ?? "").trim();
  return [
    injected({ shimDisconnect: true }),
    // Smart Wallet signs with a passkey in a popup, so it needs no extension.
    // The SDK is loaded lazily by the connector on first use.
    coinbaseWallet({ appName: "OpenBet", preference: { options: "all" } }),
    ...(projectId ? [walletConnect({ projectId, showQrModal: true })] : []),
  ];
}

export const wagmiConfig = createConfig({
  chains: SUPPORTED_CHAINS,
  transports,
  connectors: buildWagmiConnectors(),
  multiInjectedProviderDiscovery: true,
  ssr: true,
});

const THEME_STORAGE_KEY = "openbet.theme";
const LOCALE_STORAGE_KEY = "openbet.locale";
const DEPLOYMENTS_STORAGE_KEY = "openbet.deployments.v1";

export type ThemeMode = "light" | "dark" | "system";

function isThemeMode(value: unknown): value is ThemeMode {
  return value === "light" || value === "dark" || value === "system";
}

export interface I18nContextValue {
  locale: Locale;
  setLocale: (locale: Locale) => void;
  dict: TranslationDictionary;
}

const I18nContext = createContext<I18nContextValue | null>(null);

function I18nProvider({ children }: { children: ReactNode }) {
  const [locale, setLocaleState] = useState<Locale>(DEFAULT_LOCALE);
  const dict = useMemo(() => getDictionary(locale), [locale]);

  const setLocale = useCallback((next: Locale) => {
    setLocaleState(next);
    try {
      window.localStorage.setItem(LOCALE_STORAGE_KEY, next);
    } catch {
      // Storage may be unavailable in private browsing modes.
    }
    if (typeof document !== "undefined") {
      document.documentElement.lang = next;
    }
  }, []);

  useEffect(() => {
    let saved: string | null = null;
    try {
      saved = window.localStorage.getItem(LOCALE_STORAGE_KEY);
    } catch {
      saved = null;
    }
    const next = isLocale(saved)
      ? saved
      : normalizeLocale(typeof navigator !== "undefined" ? navigator.language : null);
    setLocaleState(next);
    document.documentElement.lang = next;
  }, []);

  const value = useMemo<I18nContextValue>(
    () => ({ locale, setLocale, dict }),
    [locale, setLocale, dict],
  );
  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  const value = useContext(I18nContext);
  if (!value) throw new Error("useI18n must be used within Providers");
  return value;
}

export interface ThemeContextValue {
  theme: ThemeMode;
  resolvedTheme: "light" | "dark";
  setTheme: (theme: ThemeMode) => void;
}

const ThemeContext = createContext<ThemeContextValue | null>(null);

function ThemeProvider({ children }: { children: ReactNode }) {
  const [theme, setThemeState] = useState<ThemeMode>("system");
  const [resolvedTheme, setResolvedTheme] = useState<"light" | "dark">("light");
  const [hydrated, setHydrated] = useState(false);

  useEffect(() => {
    let saved: string | null = null;
    try {
      saved = window.localStorage.getItem(THEME_STORAGE_KEY);
    } catch {
      saved = null;
    }
    setThemeState(isThemeMode(saved) ? saved : "system");
    setHydrated(true);
  }, []);

  useEffect(() => {
    if (!hydrated) return;
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const apply = () => {
      const isDark = theme === "dark" || (theme === "system" && media.matches);
      document.documentElement.classList.toggle("dark", isDark);
      setResolvedTheme(isDark ? "dark" : "light");
    };
    apply();
    if (theme === "system") {
      media.addEventListener("change", apply);
      return () => media.removeEventListener("change", apply);
    }
    return undefined;
  }, [theme, hydrated]);

  const setTheme = useCallback((next: ThemeMode) => {
    setThemeState(next);
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch {
      // Storage may be unavailable in private browsing modes.
    }
  }, []);

  const value = useMemo<ThemeContextValue>(
    () => ({ theme, resolvedTheme, setTheme }),
    [theme, resolvedTheme, setTheme],
  );
  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme(): ThemeContextValue {
  const value = useContext(ThemeContext);
  if (!value) throw new Error("useTheme must be used within Providers");
  return value;
}

function sanitizeStoredOverrides(input: unknown): Record<string, Partial<ChainContracts>> {
  if (!input || typeof input !== "object" || Array.isArray(input)) return {};
  const result: Record<string, Partial<ChainContracts>> = {};
  for (const [chainKey, rawEntry] of Object.entries(input as Record<string, unknown>)) {
    if (!/^\d+$/.test(chainKey) || Number(chainKey) <= 0) continue;
    if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) continue;
    const entry = rawEntry as Record<string, unknown>;
    const parsed: Partial<ChainContracts> = {};
    for (const key of [
      "core",
      "pool",
      "socialMultisigResolver",
      "chainlinkPriceResolver",
      "optimisticBondResolver",
      "order",
      "nativeRouter",
    ] as const) {
      if (typeof entry[key] === "string") {
        const address = parseAddressField(entry[key] as string);
        if (address) parsed[key] = address;
      }
    }
    if (Object.keys(parsed).length > 0) {
      result[chainKey] = parsed;
    }
  }
  return result;
}

export interface MissingContractBytecode {
  key: keyof ChainContracts;
  address: Address;
}

export interface DeploymentBytecodeStatus {
  chainId: number;
  checking: boolean;
  checked: boolean;
  missing: MissingContractBytecode[];
  rpcError: boolean;
}

export interface DeploymentOverrideContextValue {
  activeChainId: number;
  walletChainId: number | null;
  walletOnUnsupportedChain: boolean;
  overrides: RuntimeDeploymentOverrides;
  resolvedDeployment: ResolvedDeployment;
  setChainOverride: (chainId: number, contracts: ChainContracts) => void;
  clearChainOverride: (chainId: number) => void;
  bytecodeStatus: DeploymentBytecodeStatus;
  recheckBytecode: () => void;
}

const DeploymentOverrideContext = createContext<DeploymentOverrideContextValue | null>(null);

function DeploymentOverrideProvider({ children }: { children: ReactNode }) {
  const activeChainId = useChainId();
  const {
    address: connectedAddress,
    chainId: rawWalletChainId,
    isConnected,
  } = useAccount();
  const queryClient = useQueryClient();
  const publicClient = usePublicClient({ chainId: activeChainId });
  const walletChainId = isConnected ? (rawWalletChainId ?? null) : null;
  const walletOnUnsupportedChain =
    isConnected &&
    (rawWalletChainId === undefined || !isSupportedChainId(rawWalletChainId));
  const [overrides, setOverrides] = useState<Record<string, Partial<ChainContracts>>>({});
  const [recheckNonce, setRecheckNonce] = useState(0);
  const [bytecodeStatus, setBytecodeStatus] = useState<DeploymentBytecodeStatus>({
    chainId: activeChainId,
    checking: false,
    checked: false,
    missing: [],
    rpcError: false,
  });

  useEffect(() => {
    try {
      const raw = window.localStorage.getItem(DEPLOYMENTS_STORAGE_KEY);
      if (!raw) return;
      setOverrides(sanitizeStoredOverrides(JSON.parse(raw)));
    } catch {
      // Ignore corrupt storage entries and fall back to configured deployments.
    }
  }, []);

  // wagmi caches walletClient/connectorClient per chain; switching the browser
  // wallet away from an unsupported chain must invalidate those queries so
  // useWalletClient recovers without a full page reload.
  useEffect(() => {
    void queryClient.invalidateQueries({ queryKey: ["walletClient"] });
    void queryClient.invalidateQueries({ queryKey: ["connectorClient"] });
  }, [queryClient, isConnected, connectedAddress, rawWalletChainId, activeChainId]);

  const persistOverrides = useCallback(
    (next: Record<string, Partial<ChainContracts>>) => {
      setOverrides(next);
      try {
        window.localStorage.setItem(DEPLOYMENTS_STORAGE_KEY, JSON.stringify(next));
      } catch {
        // Ignore storage write failures; the in-memory override still applies.
      }
    },
    [],
  );

  const setChainOverride = useCallback(
    (chainId: number, contracts: ChainContracts) => {
      persistOverrides({ ...overrides, [String(chainId)]: contracts });
    },
    [overrides, persistOverrides],
  );

  const clearChainOverride = useCallback(
    (chainId: number) => {
      const next = { ...overrides };
      delete next[String(chainId)];
      persistOverrides(next);
    },
    [overrides, persistOverrides],
  );

  const resolvedDeployment = useMemo(
    () => resolveDeployment(activeChainId, overrides),
    [activeChainId, overrides],
  );

  const contracts = resolvedDeployment.contracts;

  useEffect(() => {
    let cancelled = false;
    if (!publicClient || !contracts) {
      setBytecodeStatus({
        chainId: activeChainId,
        checking: false,
        checked: false,
        missing: [],
        rpcError: false,
      });
      return;
    }

    setBytecodeStatus({
      chainId: activeChainId,
      checking: true,
      checked: false,
      missing: [],
      rpcError: false,
    });

    const entries = Object.entries(contracts) as Array<[keyof ChainContracts, Address | undefined]>;
    void (async () => {
      const missing: MissingContractBytecode[] = [];
      let rpcError = false;
      await Promise.all(
        entries.map(async ([key, address]) => {
          if (!address) return;
          try {
            const bytecode = await publicClient.getBytecode({ address });
            if (!bytecode || bytecode === "0x") {
              missing.push({ key, address });
            }
          } catch {
            rpcError = true;
          }
        }),
      );
      if (!cancelled) {
        missing.sort((a, b) => a.key.localeCompare(b.key));
        setBytecodeStatus({
          chainId: activeChainId,
          checking: false,
          checked: true,
          missing,
          rpcError,
        });
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [publicClient, contracts, activeChainId, recheckNonce]);

  const recheckBytecode = useCallback(() => setRecheckNonce((value) => value + 1), []);

  const value = useMemo<DeploymentOverrideContextValue>(
    () => ({
      activeChainId,
      walletChainId,
      walletOnUnsupportedChain,
      overrides,
      resolvedDeployment,
      setChainOverride,
      clearChainOverride,
      bytecodeStatus,
      recheckBytecode,
    }),
    [
      activeChainId,
      walletChainId,
      walletOnUnsupportedChain,
      overrides,
      resolvedDeployment,
      setChainOverride,
      clearChainOverride,
      bytecodeStatus,
      recheckBytecode,
    ],
  );

  return (
    <DeploymentOverrideContext.Provider value={value}>
      {children}
    </DeploymentOverrideContext.Provider>
  );
}

export function useDeploymentOverride(): DeploymentOverrideContextValue {
  const value = useContext(DeploymentOverrideContext);
  if (!value) throw new Error("useDeploymentOverride must be used within Providers");
  return value;
}

export interface ChainTimestampContextValue {
  chainId: number | null;
  chainNow: bigint | null;
  isLoading: boolean;
  refreshChainTimestamp: () => Promise<void>;
}

const ChainTimestampContext = createContext<ChainTimestampContextValue | null>(null);

const ANVIL_CHAIN_ID = 31337;

export interface PolledChainClockState {
  chainId: number;
  chainNow: bigint | null;
  lastBlockNumber: bigint | null;
  lastBlockTimestamp: bigint | null;
  automine: boolean | null;
}

export interface PolledBlock {
  number: bigint;
  timestamp: bigint;
}

interface ChainClockSample {
  block: PolledBlock;
  automine: boolean | null;
}

interface TargetChainClockState {
  chainId: number | null;
  chainNow: bigint | null;
  lastBlockNumber: bigint | null;
  lastBlockTimestamp: bigint | null;
  automine: boolean | null;
  isLoading: boolean;
}

/**
 * Transitions the polled chain clock state using a freshly read block and the
 * optional Anvil automine status.
 *
 * An idle automine Anvil keeps returning the same block number/timestamp, so
 * overwriting `chainNow` with that frozen timestamp would reset the local 1s
 * interpolation tick back to `T` every poll. Only snap back to the authoritative
 * block timestamp when the chain actually advances (new block, reorg, or
 * `evm_setNextBlockTimestamp`), on the initial load, or when Anvil explicitly
 * reports automine disabled (paused chain).
 */
export function reconcilePolledChainClock(
  previous: PolledChainClockState,
  chainId: number,
  block: PolledBlock,
  automine: boolean | null,
): PolledChainClockState {
  if (previous.chainId !== chainId || previous.chainNow === null) {
    return {
      chainId,
      chainNow: block.timestamp,
      lastBlockNumber: block.number,
      lastBlockTimestamp: block.timestamp,
      automine,
    };
  }

  const blockChanged =
    block.number !== previous.lastBlockNumber ||
    block.timestamp !== previous.lastBlockTimestamp;
  if (blockChanged || automine === false) {
    return {
      chainId,
      chainNow: block.timestamp,
      lastBlockNumber: block.number,
      lastBlockTimestamp: block.timestamp,
      automine,
    };
  }

  return {
    chainId,
    chainNow: previous.chainNow >= block.timestamp ? previous.chainNow : block.timestamp,
    lastBlockNumber: block.number,
    lastBlockTimestamp: block.timestamp,
    automine,
  };
}

export function advanceChainClockTick<
  T extends { chainId: number | null; chainNow: bigint | null; automine: boolean | null },
>(state: T, chainId: number): T {
  if (state.chainId !== chainId || state.chainNow === null || state.automine === false) {
    return state;
  }
  return { ...state, chainNow: state.chainNow + 1n };
}

async function readChainClockSample(
  publicClient: PublicClient,
  chainId: number,
): Promise<ChainClockSample> {
  const [block, automine] = await Promise.all([
    publicClient.getBlock(),
    chainId === ANVIL_CHAIN_ID
      ? publicClient
          .request({ method: "anvil_getAutomine" as never })
          .then((value) => Boolean(value))
          .catch(() => null)
      : Promise.resolve<boolean | null>(null),
  ]);
  return {
    block: { number: block.number, timestamp: block.timestamp },
    automine,
  };
}

function reconcileTargetChainClock(
  previous: TargetChainClockState,
  chainId: number,
  sample: ChainClockSample,
): TargetChainClockState {
  const base: PolledChainClockState =
    previous.chainId === chainId
      ? {
          chainId,
          chainNow: previous.chainNow,
          lastBlockNumber: previous.lastBlockNumber,
          lastBlockTimestamp: previous.lastBlockTimestamp,
          automine: previous.automine,
        }
      : {
          chainId,
          chainNow: null,
          lastBlockNumber: null,
          lastBlockTimestamp: null,
          automine: null,
        };
  const next = reconcilePolledChainClock(base, chainId, sample.block, sample.automine);
  return { ...next, isLoading: false };
}

function ChainTimestampProvider({ children }: { children: ReactNode }) {
  const activeChainId = useChainId();
  const publicClient = usePublicClient({ chainId: activeChainId });
  const [state, setState] = useState<PolledChainClockState>({
    chainId: activeChainId,
    chainNow: null,
    lastBlockNumber: null,
    lastBlockTimestamp: null,
    automine: null,
  });

  const refreshChainTimestamp = useCallback(async () => {
    if (!publicClient) return;
    try {
      const sample = await readChainClockSample(publicClient, activeChainId);
      setState((previous) =>
        reconcilePolledChainClock(previous, activeChainId, sample.block, sample.automine),
      );
    } catch {
      // Keep ticking from the last known block timestamp when the RPC is unavailable.
    }
  }, [publicClient, activeChainId]);

  useEffect(() => {
    let cancelled = false;
    setState({
      chainId: activeChainId,
      chainNow: null,
      lastBlockNumber: null,
      lastBlockTimestamp: null,
      automine: null,
    });

    const fetchLatest = async () => {
      if (!publicClient) return;
      try {
        const sample = await readChainClockSample(publicClient, activeChainId);
        if (!cancelled) {
          setState((previous) =>
            reconcilePolledChainClock(previous, activeChainId, sample.block, sample.automine),
          );
        }
      } catch {
        // Keep previous state; the local tick will continue once loaded.
      }
    };

    void fetchLatest();

    const tickTimer = window.setInterval(() => {
      setState((previous) => advanceChainClockTick(previous, activeChainId));
    }, 1000);

    const refreshTimer = window.setInterval(
      () => {
        void fetchLatest();
      },
      activeChainId === ANVIL_CHAIN_ID ? 4000 : 15000,
    );

    return () => {
      cancelled = true;
      window.clearInterval(tickTimer);
      window.clearInterval(refreshTimer);
    };
  }, [publicClient, activeChainId]);

  const value = useMemo<ChainTimestampContextValue>(
    () => ({
      chainId: state.chainId === activeChainId ? state.chainId : null,
      chainNow: state.chainId === activeChainId ? state.chainNow : null,
      isLoading: state.chainId === activeChainId && state.chainNow === null,
      refreshChainTimestamp,
    }),
    [state, activeChainId, refreshChainTimestamp],
  );

  return (
    <ChainTimestampContext.Provider value={value}>{children}</ChainTimestampContext.Provider>
  );
}

export function useChainTimestamp(chainId?: number): ChainTimestampContextValue {
  const value = useContext(ChainTimestampContext);
  if (!value) throw new Error("useChainTimestamp must be used within Providers");
  const needsTargetFetch =
    chainId !== undefined && isSupportedChainId(chainId) && value.chainId !== chainId;
  const targetPublicClient = usePublicClient({
    chainId: needsTargetFetch ? chainId : undefined,
  });
  const [targetState, setTargetState] = useState<TargetChainClockState>({
    chainId: null,
    chainNow: null,
    lastBlockNumber: null,
    lastBlockTimestamp: null,
    automine: null,
    isLoading: false,
  });

  const refreshTargetChainTimestamp = useCallback(async () => {
    if (!needsTargetFetch || chainId === undefined || !targetPublicClient) return;
    try {
      const sample = await readChainClockSample(targetPublicClient, chainId);
      setTargetState((previous) => reconcileTargetChainClock(previous, chainId, sample));
    } catch {
      // Keep the last known target-chain timestamp; periodic refresh will retry.
    }
  }, [needsTargetFetch, targetPublicClient, chainId]);

  useEffect(() => {
    let cancelled = false;
    if (!needsTargetFetch || chainId === undefined || !targetPublicClient) {
      setTargetState({
        chainId: null,
        chainNow: null,
        lastBlockNumber: null,
        lastBlockTimestamp: null,
        automine: null,
        isLoading: false,
      });
      return;
    }
    setTargetState({
      chainId,
      chainNow: null,
      lastBlockNumber: null,
      lastBlockTimestamp: null,
      automine: null,
      isLoading: true,
    });

    const fetchLatest = async () => {
      try {
        const sample = await readChainClockSample(targetPublicClient, chainId);
        if (!cancelled) {
          setTargetState((previous) => reconcileTargetChainClock(previous, chainId, sample));
        }
      } catch {
        if (!cancelled) {
          setTargetState((previous) =>
            previous.chainId === chainId
              ? { ...previous, isLoading: false }
              : {
                  chainId: null,
                  chainNow: null,
                  lastBlockNumber: null,
                  lastBlockTimestamp: null,
                  automine: null,
                  isLoading: false,
                },
          );
        }
      }
    };

    void fetchLatest();

    const tickTimer = window.setInterval(() => {
      setTargetState((previous) => advanceChainClockTick(previous, chainId));
    }, 1000);
    const refreshTimer = window.setInterval(
      () => {
        void fetchLatest();
      },
      chainId === ANVIL_CHAIN_ID ? 4000 : 15000,
    );

    return () => {
      cancelled = true;
      window.clearInterval(tickTimer);
      window.clearInterval(refreshTimer);
    };
  }, [needsTargetFetch, targetPublicClient, chainId]);

  if (chainId === undefined) return value;
  if (!needsTargetFetch) {
    if (value.chainId === chainId) return value;
    return {
      chainId,
      chainNow: null,
      isLoading: false,
      refreshChainTimestamp: value.refreshChainTimestamp,
    };
  }
  return {
    chainId,
    chainNow: targetState.chainId === chainId ? targetState.chainNow : null,
    isLoading: targetState.chainId !== chainId || targetState.isLoading,
    refreshChainTimestamp: refreshTargetChainTimestamp,
  };
}

export function Providers({ children }: { children: ReactNode }) {
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            retry: 1,
            refetchOnWindowFocus: false,
          },
        },
      }),
  );

  return (
    <WagmiProvider config={wagmiConfig}>
      <QueryClientProvider client={queryClient}>
        <DeploymentOverrideProvider>
          <I18nProvider>
            <ThemeProvider>
              <SolanaProvider>
                <ChainTimestampProvider>{children}</ChainTimestampProvider>
              </SolanaProvider>
            </ThemeProvider>
          </I18nProvider>
        </DeploymentOverrideProvider>
      </QueryClientProvider>
    </WagmiProvider>
  );
}
