"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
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
import {
  SolanaBlockhashExpiredError,
  SolanaRpcClient,
  SolanaRpcError,
  SolanaTransactionError,
  type ProgramImmutabilityReport,
  type SendAndConfirmResult,
} from "../../solana/rpc";
import {
  compileLegacyTransactionMessage,
  serializeLegacyTransactionPacket,
  type SolanaInstruction,
} from "../../solana/tx";
import {
  connectSolanaWallet,
  createLegacyWalletTransactionAdapter,
  detectSolanaWallets,
  disconnectSolanaWallet,
  signAndSendSolanaTransaction,
  signLegacyTransactionPacket,
  signSolanaMessage,
  subscribeSolanaWallets,
  SolanaWalletError,
  type DetectedSolanaWallet,
  type SignedSolanaMessage,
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
  selectedWalletId: DetectedSolanaWallet["id"] | null;
  setSelectedWalletId: (walletId: DetectedSolanaWallet["id"] | null) => void;
  isConnected: boolean;
  isConnecting: boolean;
  error: string | null;
  connect: (walletId?: DetectedSolanaWallet["id"]) => Promise<string | null>;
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
  getRpcForCluster: (cluster?: SolanaCluster) => SolanaRpcClient;
  submitInstructions: (
    instructions: readonly SolanaInstruction[],
    options?: { cluster?: SolanaCluster },
  ) => Promise<SendAndConfirmResult>;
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

export function deriveSolanaClusterFromQuery(
  input: string | URLSearchParams,
): SolanaCluster | null {
  const params =
    typeof input === "string"
      ? new URLSearchParams(input.startsWith("?") ? input.slice(1) : input)
      : input;
  if (params.has("chain") || params.has("contract") || params.has("id")) {
    return null;
  }
  if (deriveChainFamilyFromQuery(params) !== "solana") return null;
  const rawCluster = params.get("cluster");
  return isSolanaCluster(rawCluster) ? rawCluster : null;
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

interface SolanaClockState {
  cluster: SolanaCluster;
  now: bigint | null;
  lastPolled: bigint | null;
}

function reconcileClockState(
  previous: SolanaClockState,
  cluster: SolanaCluster,
  polledNow: bigint,
): SolanaClockState {
  if (
    previous.cluster !== cluster ||
    previous.now === null ||
    previous.lastPolled === null ||
    polledNow !== previous.lastPolled
  ) {
    return { cluster, now: polledNow, lastPolled: polledNow };
  }
  return {
    cluster,
    now: previous.now >= polledNow ? previous.now : polledNow,
    lastPolled: polledNow,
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
  const [clockState, setClockState] = useState<SolanaClockState>({
    cluster: defaultClusterFromEnv(),
    now: null,
    lastPolled: null,
  });

  const [wallets, setWallets] = useState<DetectedSolanaWallet[]>([]);
  const [selectedWalletId, setSelectedWalletId] = useState<
    DetectedSolanaWallet["id"] | null
  >(null);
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

  const familyHydratedRef = useRef(false);

  // Keep the pre-hydration `data-openbet-family` attribute in sync with React state.
  useEffect(() => {
    if (!familyHydratedRef.current) return;
    if (typeof document !== "undefined") {
      document.documentElement.dataset.openbetFamily = chainFamily;
    }
  }, [chainFamily]);

  const setActiveCluster = useCallback((cluster: SolanaCluster) => {
    if (!isSolanaCluster(cluster)) return;
    setActiveClusterState(cluster);
    try {
      window.localStorage.setItem(CLUSTER_STORAGE_KEY, cluster);
    } catch {
      // Storage may be unavailable in private browsing modes.
    }
  }, []);

  const syncChainFamilyFromQuery = useCallback(
    (query: string | URLSearchParams) => {
      const family = deriveChainFamilyFromQuery(query);
      if (family !== null) setChainFamily(family);
      const urlCluster = deriveSolanaClusterFromQuery(query);
      if (urlCluster !== null) setActiveCluster(urlCluster);
    },
    [setChainFamily, setActiveCluster],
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
    const resolvedFamily: ChainFamily =
      fromUrl ??
      (savedFamily === "evm" || savedFamily === "solana" ? savedFamily : "evm");
    familyHydratedRef.current = true;
    if (typeof document !== "undefined") {
      document.documentElement.dataset.openbetFamily = resolvedFamily;
    }
    const clusterFromUrl = deriveSolanaClusterFromQuery(window.location.search);
    if (clusterFromUrl !== null) {
      setActiveCluster(clusterFromUrl);
    }
  }, [setActiveCluster]);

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

  const rpcCacheRef = useRef<
    Map<SolanaCluster, { url: string; client: SolanaRpcClient }>
  >(new Map());

  const getOrCreateClusterRpc = useCallback((cluster: SolanaCluster): SolanaRpcClient => {
    const url = getSolanaRpcUrl(cluster);
    const cached = rpcCacheRef.current.get(cluster);
    if (cached && cached.url === url) return cached.client;
    const client = new SolanaRpcClient({ url });
    rpcCacheRef.current.set(cluster, { url, client });
    return client;
  }, []);

  const rpc = useMemo(
    () => getOrCreateClusterRpc(activeCluster),
    [activeCluster, getOrCreateClusterRpc],
  );

  const getRpcForCluster = useCallback(
    (cluster?: SolanaCluster): SolanaRpcClient => {
      return getOrCreateClusterRpc(cluster ?? activeCluster);
    },
    [activeCluster, getOrCreateClusterRpc],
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
        const clusterRpc = getOrCreateClusterRpc(cluster);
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
    [getOrCreateClusterRpc],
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
    setClockState({ cluster: activeCluster, now: null, lastPolled: null });
    const clusterRpc = getOrCreateClusterRpc(activeCluster);

    const refresh = async () => {
      try {
        const polledNow = await clusterRpc.getClockUnixTimestamp();
        if (!cancelled) {
          setClockState((previous) => reconcileClockState(previous, activeCluster, polledNow));
        }
      } catch {
        // Keep ticking from the last authoritative clock timestamp.
      }
    };

    void refresh();

    const tickTimer = window.setInterval(() => {
      setClockState((previous) =>
        previous.cluster === activeCluster && previous.now !== null
          ? { ...previous, now: previous.now + 1n }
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
      const polledNow = await clusterRpc.getClockUnixTimestamp();
      setClockState((previous) => reconcileClockState(previous, activeCluster, polledNow));
    } catch {
      // Keep the last known timestamp when the RPC is unavailable.
    }
  }, [activeCluster]);

  useEffect(() => {
    let unsubscribe: (() => void) | null = null;
    try {
      unsubscribe = subscribeSolanaWallets((detected) => {
        setWallets(detected);
      });
    } catch {
      setWallets(detectSolanaWallets());
    }
    return () => {
      unsubscribe?.();
    };
  }, []);

  const selectedWallet = useMemo(() => {
    if (selectedWalletId !== null) {
      const match = wallets.find((wallet) => wallet.id === selectedWalletId);
      if (match) return match;
    }
    return wallets[0] ?? null;
  }, [wallets, selectedWalletId]);

  const connect = useCallback(
    async (walletId?: DetectedSolanaWallet["id"]): Promise<string | null> => {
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
      return signAndSendSolanaTransaction(selectedWallet.provider, transaction, {
        sendRawTransaction: (rawTx) => rpc.sendRawTransaction(rawTx),
      });
    },
    [rpc, selectedWallet],
  );

  const submitInstructions = useCallback(
    async (
      instructions: readonly SolanaInstruction[],
      options?: { cluster?: SolanaCluster },
    ): Promise<SendAndConfirmResult> => {
      if (options?.cluster !== undefined && options.cluster !== activeCluster) {
        throw new SolanaWalletError(
          `Cluster mismatch: market is on ${options.cluster} but active cluster is ${activeCluster}`,
        );
      }
      if (publicKey === null || selectedWallet === null) {
        throw new SolanaWalletError("No Solana wallet connected");
      }
      const targetRpc = options?.cluster ? getRpcForCluster(options.cluster) : rpc;
      const { blockhash, lastValidBlockHeight } = await targetRpc.getLatestBlockhash();
      const compiled = compileLegacyTransactionMessage({
        feePayer: publicKey,
        recentBlockhash: blockhash,
        instructions,
      });
      if (compiled.requiredSignatures !== 1 || compiled.signersOrder[0] !== publicKey) {
        throw new SolanaWalletError(
          "Transaction requires additional signers beyond the connected wallet",
        );
      }
      const unsignedPacket = serializeLegacyTransactionPacket(compiled.messageBytes, [
        new Uint8Array(64),
      ]);

      if (typeof selectedWallet.provider.signTransaction === "function") {
        const signedPacket = await signLegacyTransactionPacket(
          selectedWallet.provider,
          unsignedPacket,
          1,
        );
        const confirmed = await targetRpc.sendAndConfirmWithBlockhashExpiry({
          transaction: signedPacket,
          lastValidBlockHeight,
        });
        void refreshSolanaClock();
        return confirmed;
      }

      const signature = await signAndSendSolanaTransaction(
        selectedWallet.provider,
        createLegacyWalletTransactionAdapter(unsignedPacket, 1),
        { cluster: options?.cluster ?? activeCluster },
      );
      const startedAt = Date.now();
      for (;;) {
        const [status] = await targetRpc.getSignatureStatuses([signature], false);
        if (status) {
          if (status.err !== null && status.err !== undefined) {
            throw new SolanaTransactionError(signature, JSON.stringify(status.err));
          }
          if (
            status.confirmationStatus === "confirmed" ||
            status.confirmationStatus === "finalized"
          ) {
            void refreshSolanaClock();
            return {
              signature,
              confirmationStatus: status.confirmationStatus,
              slot: status.slot || null,
            };
          }
        }
        const landed =
          status !== null &&
          status !== undefined &&
          status.err === null &&
          status.confirmationStatus !== null;
        const blockHeight = await targetRpc.getBlockHeight();
        if (!landed && blockHeight > lastValidBlockHeight) {
          throw new SolanaBlockhashExpiredError(signature, lastValidBlockHeight, blockHeight);
        }
        if (Date.now() - startedAt > 90_000) {
          throw new SolanaRpcError(
            `Timed out after 90000ms waiting for transaction ${signature} to be confirmed`,
          );
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 500));
      }
    },
    [activeCluster, getRpcForCluster, publicKey, selectedWallet, rpc, refreshSolanaClock],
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
      getRpcForCluster,
      submitInstructions,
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
      getRpcForCluster,
      submitInstructions,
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

export function useSolanaClock(targetCluster?: SolanaCluster): {
  clockNow: bigint | null;
  refreshClock: () => Promise<void>;
} {
  const ctx = useSolana();
  const effectiveCluster = targetCluster ?? ctx.activeCluster;
  const usingActiveCluster = effectiveCluster === ctx.activeCluster;
  const [localClockState, setLocalClockState] = useState<SolanaClockState>({
    cluster: effectiveCluster,
    now: null,
    lastPolled: null,
  });

  useEffect(() => {
    if (usingActiveCluster) {
      setLocalClockState((previous) =>
        previous.cluster === effectiveCluster &&
        previous.now === null &&
        previous.lastPolled === null
          ? previous
          : { cluster: effectiveCluster, now: null, lastPolled: null },
      );
      return;
    }
    let cancelled = false;
    setLocalClockState({
      cluster: effectiveCluster,
      now: null,
      lastPolled: null,
    });
    const clusterRpc = new SolanaRpcClient({ url: getSolanaRpcUrl(effectiveCluster) });

    const refresh = async () => {
      try {
        const polledNow = await clusterRpc.getClockUnixTimestamp();
        if (!cancelled) {
          setLocalClockState((previous) =>
            reconcileClockState(previous, effectiveCluster, polledNow),
          );
        }
      } catch {
        // Keep ticking from the last authoritative clock timestamp.
      }
    };

    void refresh();

    const tickTimer = window.setInterval(() => {
      setLocalClockState((previous) =>
        previous.cluster === effectiveCluster && previous.now !== null
          ? { ...previous, now: previous.now + 1n }
          : previous,
      );
    }, 1000);
    const refreshTimer = window.setInterval(
      () => {
        void refresh();
      },
      effectiveCluster === "localnet" ? 4000 : 15000,
    );

    return () => {
      cancelled = true;
      window.clearInterval(tickTimer);
      window.clearInterval(refreshTimer);
    };
  }, [effectiveCluster, usingActiveCluster]);

  const refreshExternalClock = useCallback(async () => {
    try {
      const clusterRpc = new SolanaRpcClient({ url: getSolanaRpcUrl(effectiveCluster) });
      const polledNow = await clusterRpc.getClockUnixTimestamp();
      setLocalClockState((previous) =>
        reconcileClockState(previous, effectiveCluster, polledNow),
      );
    } catch {
      // Keep the last known timestamp when the RPC is unavailable.
    }
  }, [effectiveCluster]);

  if (usingActiveCluster) {
    return {
      clockNow: ctx.solanaClockNow,
      refreshClock: ctx.refreshSolanaClock,
    };
  }

  return {
    clockNow:
      localClockState.cluster === effectiveCluster ? localClockState.now : null,
    refreshClock: refreshExternalClock,
  };
}
