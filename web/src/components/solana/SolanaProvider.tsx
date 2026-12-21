"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";

import { readPublicEnv } from "../../config/env";
import {
  getSolanaRpcUrl,
  isSolanaCluster,
  resolveSolanaDeployment,
  type ResolvedSolanaDeployment,
  type RuntimeSolanaDeploymentOverrides,
  type SolanaCluster,
  type SolanaRuntimeDeploymentOverride,
} from "../../config/solana";
import { parseSolanaPubkey } from "../../solana/base58";
import { SolanaRpcClient, type ProgramImmutabilityReport } from "../../solana/rpc";
import {
  connectSolanaWallet,
  detectSolanaWallets,
  disconnectSolanaWallet,
  signAndSendSolanaTransaction,
  signSolanaMessage,
  type DetectedSolanaWallet,
  type SignedSolanaMessage,
  type SolanaWalletId,
} from "../../solana/wallet";

export type ChainFamily = "evm" | "solana";

const FAMILY_STORAGE_KEY = "openbet.family.v1";
const CLUSTER_STORAGE_KEY = "openbet.solana.cluster.v1";
const SOLANA_DEPLOYMENTS_STORAGE_KEY = "openbet.solana.deployments.v1";

export interface SolanaProgramImmutabilityStatus extends ProgramImmutabilityReport {
  readonly rpcError: string | null;
  readonly checking: boolean;
}

export interface SolanaWalletContextValue {
  publicKey: string | null;
  wallets: DetectedSolanaWallet[];
  selectedWalletId: SolanaWalletId | null;
  setSelectedWalletId: (walletId: SolanaWalletId | null) => void;
  isConnected: boolean;
  isConnecting: boolean;
  error: string | null;
  connect: (walletId?: SolanaWalletId) => Promise<string | null>;
  disconnect: () => Promise<void>;
  signMessage: (message: string, display?: "utf8" | "hex") => Promise<SignedSolanaMessage>;
  signAndSendTransaction: (transaction: Uint8Array) => Promise<string>;
}

export interface SolanaContextValue {
  chainFamily: ChainFamily;
  setChainFamily: (family: ChainFamily) => void;
  syncChainFamilyFromQuery: (query: string | URLSearchParams) => void;
  activeCluster: SolanaCluster;
  setActiveCluster: (cluster: SolanaCluster) => void;
  solanaOverrides: RuntimeSolanaDeploymentOverrides;
  setClusterOverride: (
    cluster: SolanaCluster,
    override: SolanaRuntimeDeploymentOverride,
  ) => void;
  clearClusterOverride: (cluster: SolanaCluster) => void;
  resolveDeploymentForCluster: (cluster: SolanaCluster) => ResolvedSolanaDeployment;
  resolvedSolanaDeployment: ResolvedSolanaDeployment;
  rpc: SolanaRpcClient;
  programImmutability: SolanaProgramImmutabilityStatus | null;
  programImmutabilityByKey: Readonly<Record<string, SolanaProgramImmutabilityStatus>>;
  inspectProgram: (
    cluster: SolanaCluster,
    programId: string,
  ) => Promise<SolanaProgramImmutabilityStatus>;
  refreshProgramImmutability: () => Promise<void>;
  solanaClockNow: bigint | null;
  refreshSolanaClock: () => Promise<void>;
  solanaWallet: SolanaWalletContextValue;
}

const SolanaContext = createContext<SolanaContextValue | null>(null);

function defaultClusterFromEnv(): SolanaCluster {
  const configured = readPublicEnv().NEXT_PUBLIC_OPENBET_SOLANA_CLUSTER;
  return isSolanaCluster(configured) ? configured : "devnet";
}

export function deriveChainFamilyFromQuery(
  input: string | URLSearchParams,
): ChainFamily | null {
  const params =
    typeof input === "string"
      ? new URLSearchParams(input.startsWith("?") ? input.slice(1) : input)
      : input;
  const family = params.get("family");
  if (family === "solana") return "solana";
  if (family === "evm") return "evm";
  if (params.has("cluster") || params.has("program") || params.has("market")) return "solana";
  if (params.has("chain") || params.has("contract") || params.has("id")) return "evm";
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeSolanaOverrides(input: unknown): Record<string, SolanaRuntimeDeploymentOverride> {
  if (!isRecord(input)) return {};
  const result: Record<string, SolanaRuntimeDeploymentOverride> = {};
  for (const [clusterKey, rawEntry] of Object.entries(input)) {
    if (!isSolanaCluster(clusterKey) || !isRecord(rawEntry)) continue;
    const programId =
      typeof rawEntry.programId === "string" ? parseSolanaPubkey(rawEntry.programId) : null;
    if (programId === null) continue;
    let upgradeAuthority: string | null = null;
    if (typeof rawEntry.upgradeAuthority === "string") {
      upgradeAuthority = parseSolanaPubkey(rawEntry.upgradeAuthority);
    }
    result[clusterKey] = { programId, upgradeAuthority };
  }
  return result;
}

export function programImmutabilityKey(cluster: SolanaCluster, programId: string): string {
  return `${cluster}:${programId}`;
}

function errorStatus(
  programId: string,
  checking: boolean,
  rpcError: string | null,
): SolanaProgramImmutabilityStatus {
  return {
    programId,
    exists: false,
    executable: false,
    owner: null,
    programDataAddress: null,
    upgradeAuthority: null,
    isImmutable: false,
    rpcError,
    checking,
  };
}

export function SolanaProvider({ children }: { children: ReactNode }) {
  const [chainFamily, setChainFamilyState] = useState<ChainFamily>("evm");
  const [activeCluster, setActiveClusterState] = useState<SolanaCluster>(defaultClusterFromEnv);
  const [solanaOverrides, setSolanaOverrides] = useState<
    Record<string, SolanaRuntimeDeploymentOverride>
  >({});
  const [programImmutabilityByKey, setProgramImmutabilityByKey] = useState<
    Record<string, SolanaProgramImmutabilityStatus>
  >({});
  const [clockState, setClockState] = useState<{
    cluster: SolanaCluster;
    now: bigint | null;
  }>({ cluster: defaultClusterFromEnv(), now: null });

  const [wallets, setWallets] = useState<DetectedSolanaWallet[]>([]);
  const [selectedWalletId, setSelectedWalletId] = useState<SolanaWalletId | null>(null);
  const [publicKey, setPublicKey] = useState<string | null>(null);
  const [isConnecting, setIsConnecting] = useState(false);
  const [walletError, setWalletError] = useState<string | null>(null);

  const setChainFamily = useCallback((family: ChainFamily) => {
    setChainFamilyState(family);
    try {
      window.localStorage.setItem(FAMILY_STORAGE_KEY, family);
    } catch {
      // Storage may be unavailable in private browsing modes.
    }
  }, []);

  const syncChainFamilyFromQuery = useCallback(
    (query: string | URLSearchParams) => {
      const family = deriveChainFamilyFromQuery(query);
      if (family !== null) setChainFamily(family);
    },
    [setChainFamily],
  );

  // Hydrate persisted family/cluster/overrides and apply URL deep-link family.
  useEffect(() => {
    let savedFamily: string | null = null;
    let savedCluster: string | null = null;
    let savedOverrides: unknown = null;
    try {
      savedFamily = window.localStorage.getItem(FAMILY_STORAGE_KEY);
      savedCluster = window.localStorage.getItem(CLUSTER_STORAGE_KEY);
      const rawOverrides = window.localStorage.getItem(SOLANA_DEPLOYMENTS_STORAGE_KEY);
      if (rawOverrides) savedOverrides = JSON.parse(rawOverrides);
    } catch {
      savedFamily = null;
      savedCluster = null;
      savedOverrides = null;
    }
    if (savedFamily === "evm" || savedFamily === "solana") {
      setChainFamilyState(savedFamily);
    }
    if (isSolanaCluster(savedCluster)) {
      setActiveClusterState(savedCluster);
    }
    setSolanaOverrides(sanitizeSolanaOverrides(savedOverrides));

    const fromUrl = deriveChainFamilyFromQuery(window.location.search);
    if (fromUrl !== null) {
      setChainFamilyState(fromUrl);
      try {
        window.localStorage.setItem(FAMILY_STORAGE_KEY, fromUrl);
      } catch {
        // Ignore storage write failures.
      }
    }
  }, []);

  const setActiveCluster = useCallback((cluster: SolanaCluster) => {
    if (!isSolanaCluster(cluster)) return;
    setActiveClusterState(cluster);
    try {
      window.localStorage.setItem(CLUSTER_STORAGE_KEY, cluster);
    } catch {
      // Storage may be unavailable in private browsing modes.
    }
  }, []);

  const persistOverrides = useCallback(
    (next: Record<string, SolanaRuntimeDeploymentOverride>) => {
      setSolanaOverrides(next);
      try {
        window.localStorage.setItem(SOLANA_DEPLOYMENTS_STORAGE_KEY, JSON.stringify(next));
      } catch {
        // Ignore storage write failures; the in-memory override still applies.
      }
    },
    [],
  );

  const setClusterOverride = useCallback(
    (cluster: SolanaCluster, override: SolanaRuntimeDeploymentOverride) => {
      if (!isSolanaCluster(cluster)) return;
      const programId = parseSolanaPubkey(override.programId);
      if (programId === null) return;
      let upgradeAuthority: string | null = null;
      if (typeof override.upgradeAuthority === "string") {
        upgradeAuthority = parseSolanaPubkey(override.upgradeAuthority);
      }
      persistOverrides({
        ...solanaOverrides,
        [cluster]: { programId, upgradeAuthority },
      });
    },
    [solanaOverrides, persistOverrides],
  );

  const clearClusterOverride = useCallback(
    (cluster: SolanaCluster) => {
      const next = { ...solanaOverrides };
      delete next[cluster];
      persistOverrides(next);
    },
    [solanaOverrides, persistOverrides],
  );

  const resolveDeploymentForCluster = useCallback(
    (cluster: SolanaCluster) => resolveSolanaDeployment(cluster, solanaOverrides),
    [solanaOverrides],
  );

  const resolvedSolanaDeployment = useMemo(
    () => resolveSolanaDeployment(activeCluster, solanaOverrides),
    [activeCluster, solanaOverrides],
  );

  const rpc = useMemo(
    () => new SolanaRpcClient({ url: getSolanaRpcUrl(activeCluster) }),
    [activeCluster],
  );

  const inspectProgram = useCallback(
    async (cluster: SolanaCluster, programId: string): Promise<SolanaProgramImmutabilityStatus> => {
      const canonical = parseSolanaPubkey(programId);
      const key = programImmutabilityKey(cluster, canonical ?? programId);
      if (canonical === null) {
        const status = errorStatus(programId, false, "Invalid program id");
        setProgramImmutabilityByKey((previous) => ({ ...previous, [key]: status }));
        return status;
      }
      setProgramImmutabilityByKey((previous) => ({
        ...previous,
        [key]: {
          ...(previous[key] ?? errorStatus(canonical, true, null)),
          programId: canonical,
          checking: true,
          rpcError: null,
        },
      }));
      try {
        const clusterRpc = new SolanaRpcClient({ url: getSolanaRpcUrl(cluster) });
        const report = await clusterRpc.inspectProgramImmutability(canonical);
        const status: SolanaProgramImmutabilityStatus = {
          ...report,
          rpcError: null,
          checking: false,
        };
        setProgramImmutabilityByKey((previous) => ({ ...previous, [key]: status }));
        return status;
      } catch (error) {
        const status = errorStatus(
          canonical,
          false,
          error instanceof Error ? error.message : String(error),
        );
        setProgramImmutabilityByKey((previous) => ({ ...previous, [key]: status }));
        return status;
      }
    },
    [],
  );

  useEffect(() => {
    const programId = resolvedSolanaDeployment.programId;
    if (programId === null) return;
    void inspectProgram(activeCluster, programId);
  }, [activeCluster, resolvedSolanaDeployment.programId, inspectProgram]);

  const refreshProgramImmutability = useCallback(async () => {
    const programId = resolvedSolanaDeployment.programId;
    if (programId === null) return;
    await inspectProgram(activeCluster, programId);
  }, [activeCluster, resolvedSolanaDeployment.programId, inspectProgram]);

  const programImmutability = useMemo<SolanaProgramImmutabilityStatus | null>(() => {
    const programId = resolvedSolanaDeployment.programId;
    if (programId === null) return null;
    return programImmutabilityByKey[programImmutabilityKey(activeCluster, programId)] ?? null;
  }, [activeCluster, resolvedSolanaDeployment.programId, programImmutabilityByKey]);

  // Authoritative Clock sysvar polling with a 1s local interpolation tick.
  useEffect(() => {
    let cancelled = false;
    setClockState({ cluster: activeCluster, now: null });
    const clusterRpc = new SolanaRpcClient({ url: getSolanaRpcUrl(activeCluster) });

    const refresh = async () => {
      try {
        const now = await clusterRpc.getClockUnixTimestamp();
        if (!cancelled) setClockState({ cluster: activeCluster, now });
      } catch {
        // Keep ticking from the last authoritative clock timestamp.
      }
    };

    void refresh();

    const tickTimer = window.setInterval(() => {
      setClockState((previous) =>
        previous.cluster === activeCluster && previous.now !== null
          ? { cluster: activeCluster, now: previous.now + 1n }
          : previous,
      );
    }, 1000);
    const refreshTimer = window.setInterval(
      () => {
        void refresh();
      },
      activeCluster === "localnet" ? 4000 : 15000,
    );

    return () => {
      cancelled = true;
      window.clearInterval(tickTimer);
      window.clearInterval(refreshTimer);
    };
  }, [activeCluster]);

  const refreshSolanaClock = useCallback(async () => {
    try {
      const clusterRpc = new SolanaRpcClient({ url: getSolanaRpcUrl(activeCluster) });
      const now = await clusterRpc.getClockUnixTimestamp();
      setClockState({ cluster: activeCluster, now });
    } catch {
      // Keep the last known timestamp when the RPC is unavailable.
    }
  }, [activeCluster]);

  useEffect(() => {
    setWallets(detectSolanaWallets());
  }, []);

  const selectedWallet = useMemo(() => {
    if (selectedWalletId !== null) {
      const match = wallets.find((wallet) => wallet.id === selectedWalletId);
      if (match) return match;
    }
    return wallets[0] ?? null;
  }, [wallets, selectedWalletId]);

  const connect = useCallback(
    async (walletId?: SolanaWalletId): Promise<string | null> => {
      setWalletError(null);
      const detected = detectSolanaWallets();
      if (detected.length !== wallets.length) setWallets(detected);
      const target =
        walletId !== undefined
          ? detected.find((wallet) => wallet.id === walletId) ?? null
          : detected.find((wallet) => wallet.id === selectedWalletId) ?? detected[0] ?? null;
      if (!target) {
        setWalletError("No Solana wallet detected");
        return null;
      }
      setIsConnecting(true);
      try {
        const connected = await connectSolanaWallet(target.provider);
        setSelectedWalletId(target.id);
        setPublicKey(connected);
        return connected;
      } catch (error) {
        setWalletError(error instanceof Error ? error.message : String(error));
        return null;
      } finally {
        setIsConnecting(false);
      }
    },
    [selectedWalletId, wallets.length],
  );

  const disconnect = useCallback(async () => {
    setWalletError(null);
    if (selectedWallet) {
      try {
        await disconnectSolanaWallet(selectedWallet.provider);
      } catch {
        // Always clear local state even if the wallet rejects disconnect.
      }
    }
    setPublicKey(null);
  }, [selectedWallet]);

  const signMessage = useCallback(
    async (message: string, display: "utf8" | "hex" = "utf8"): Promise<SignedSolanaMessage> => {
      if (!selectedWallet) throw new Error("No Solana wallet detected");
      return signSolanaMessage(selectedWallet.provider, message, display);
    },
    [selectedWallet],
  );

  const signAndSendTransaction = useCallback(
    async (transaction: Uint8Array): Promise<string> => {
      if (!selectedWallet) throw new Error("No Solana wallet detected");
      return signAndSendSolanaTransaction(selectedWallet.provider, transaction);
    },
    [selectedWallet],
  );

  const solanaWallet = useMemo<SolanaWalletContextValue>(
    () => ({
      publicKey,
      wallets,
      selectedWalletId,
      setSelectedWalletId,
      isConnected: publicKey !== null,
      isConnecting,
      error: walletError,
      connect,
      disconnect,
      signMessage,
      signAndSendTransaction,
    }),
    [
      publicKey,
      wallets,
      selectedWalletId,
      isConnecting,
      walletError,
      connect,
      disconnect,
      signMessage,
      signAndSendTransaction,
    ],
  );

  const value = useMemo<SolanaContextValue>(
    () => ({
      chainFamily,
      setChainFamily,
      syncChainFamilyFromQuery,
      activeCluster,
      setActiveCluster,
      solanaOverrides,
      setClusterOverride,
      clearClusterOverride,
      resolveDeploymentForCluster,
      resolvedSolanaDeployment,
      rpc,
      programImmutability,
      programImmutabilityByKey,
      inspectProgram,
      refreshProgramImmutability,
      solanaClockNow: clockState.cluster === activeCluster ? clockState.now : null,
      refreshSolanaClock,
      solanaWallet,
    }),
    [
      chainFamily,
      setChainFamily,
      syncChainFamilyFromQuery,
      activeCluster,
      setActiveCluster,
      solanaOverrides,
      setClusterOverride,
      clearClusterOverride,
      resolveDeploymentForCluster,
      resolvedSolanaDeployment,
      rpc,
      programImmutability,
      programImmutabilityByKey,
      inspectProgram,
      refreshProgramImmutability,
      clockState,
      refreshSolanaClock,
      solanaWallet,
    ],
  );

  return <SolanaContext.Provider value={value}>{children}</SolanaContext.Provider>;
}

export function useSolana(): SolanaContextValue {
  const value = useContext(SolanaContext);
  if (!value) throw new Error("useSolana must be used within Providers");
  return value;
}
