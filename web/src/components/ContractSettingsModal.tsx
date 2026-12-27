"use client";

import { useEffect, useMemo, useState } from "react";
import { X } from "lucide-react";
import { useAccount, usePublicClient, useWalletClient } from "wagmi";
import type { Hex } from "viem";

import { getSupportedChain } from "../config/chains";
import type { ChainContracts } from "../config/deployments";
import { formatTemplate } from "../i18n";
import { MAX_INT256, parseTokenAmount, formatTokenAmount } from "../lib";
import { decodeOpenBetError } from "../lib/errors";
import { parseSolanaPubkey } from "../solana/base58";
import {
  useChainTimestamp,
  useDeploymentOverride,
  useI18n,
  useSolana,
  type ChainFamily,
} from "./Providers";
import { useChainlinkFeed } from "./hooks";
import {
  formatUtcTimestamp,
  parseAddressField,
  shortenAddress,
} from "./guards";
import {
  clearRuntimeEndpoints,
  readStoredEndpointOverrides,
  useRuntimeEndpoints,
  writeRuntimeEndpoints,
  type RuntimeEndpointOverrides,
} from "./runtime-settings";
import { AddressBookSection } from "./AddressBookSection";
import { simulateAndWriteContract, waitForSuccessfulReceipt } from "./tx";
import {
  CopyButton,
  DataRow,
  Field,
  INPUT_CLASS,
  InlineAlert,
  PRIMARY_BUTTON_CLASS,
  SECONDARY_BUTTON_CLASS,
  SMALL_BUTTON_CLASS,
  Spinner,
  StatusPill,
} from "./ui";

const LOCAL_DEV_ERC20_ABI = [
  {
    type: "function",
    name: "mint",
    inputs: [
      { name: "to", type: "address" },
      { name: "amount", type: "uint256" },
    ],
    outputs: [],
    stateMutability: "nonpayable",
  },
] as const;

const LOCAL_DEV_AGGREGATOR_ABI = [
  {
    type: "function",
    name: "pushRound",
    inputs: [{ name: "answer", type: "int256" }],
    outputs: [{ name: "roundId", type: "uint80" }],
    stateMutability: "nonpayable",
  },
] as const;

const REQUIRED_CONTRACT_KEYS = [
  "core",
  "pool",
  "socialMultisigResolver",
  "chainlinkPriceResolver",
] as const;

const DISPLAY_CONTRACT_KEYS: Array<keyof ChainContracts> = [
  ...REQUIRED_CONTRACT_KEYS,
  "optimisticBondResolver",
  "order",
  "nativeRouter",
];

interface OverrideInputs {
  core: string;
  pool: string;
  socialMultisigResolver: string;
  chainlinkPriceResolver: string;
  optimisticBondResolver: string;
  order: string;
  nativeRouter: string;
}

type OverrideErrors = Partial<Record<keyof OverrideInputs, string>>;

function emptyOverrideInputs(): OverrideInputs {
  return {
    core: "",
    pool: "",
    socialMultisigResolver: "",
    chainlinkPriceResolver: "",
    optimisticBondResolver: "",
    order: "",
    nativeRouter: "",
  };
}

type EndpointKey = "companionUrl" | "ipfsGatewayUrl" | "evmPaymasterUrl" | "pythHermesUrl";

const ENDPOINT_KEYS: EndpointKey[] = [
  "companionUrl",
  "ipfsGatewayUrl",
  "evmPaymasterUrl",
  "pythHermesUrl",
];

type EndpointInputs = Record<EndpointKey, string>;
type EndpointErrors = Partial<Record<EndpointKey, string>>;

function emptyEndpointInputs(): EndpointInputs {
  return {
    companionUrl: "",
    ipfsGatewayUrl: "",
    evmPaymasterUrl: "",
    pythHermesUrl: "",
  };
}

const HTTP_URL_PATTERN = /^https?:\/\/\S+$/i;

/**
 * Preserves the stored `autoPublishTerms` toggle while saving the four service
 * endpoint fields from the settings modal.
 */
export function withPreservedAutoPublishTerms(
  overrides: RuntimeEndpointOverrides,
  existing: RuntimeEndpointOverrides,
): RuntimeEndpointOverrides {
  return {
    ...overrides,
    ...(typeof existing.autoPublishTerms === "boolean"
      ? { autoPublishTerms: existing.autoPublishTerms }
      : {}),
  };
}

export function ContractSettingsModal({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const { dict } = useI18n();
  const {
    activeChainId,
    resolvedDeployment,
    setChainOverride,
    clearChainOverride,
    bytecodeStatus,
    recheckBytecode,
  } = useDeploymentOverride();
  const {
    chainFamily,
    activeCluster,
    resolvedSolanaDeployment,
    programImmutability,
    setClusterOverride,
    clearClusterOverride,
    refreshProgramImmutability,
  } = useSolana();
  const { address } = useAccount();
  const publicClient = usePublicClient({ chainId: activeChainId });
  const { data: walletClient } = useWalletClient();
  const { refreshChainTimestamp } = useChainTimestamp(activeChainId);

  const [inputs, setInputs] = useState<OverrideInputs>(emptyOverrideInputs);
  const [inputErrors, setInputErrors] = useState<OverrideErrors>({});
  const [usdcInput, setUsdcInput] = useState("");
  const [wethInput, setWethInput] = useState("");
  const [feedInput, setFeedInput] = useState("");
  const [usdcAmount, setUsdcAmount] = useState("1000");
  const [wethAmount, setWethAmount] = useState("10");
  const [priceInput, setPriceInput] = useState("3000");
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const [faucetError, setFaucetError] = useState<string | null>(null);
  const [lastTxHash, setLastTxHash] = useState<Hex | null>(null);
  const [settingsFamily, setSettingsFamily] = useState<ChainFamily | null>(null);
  const [solanaProgramInput, setSolanaProgramInput] = useState("");
  const [solanaProgramError, setSolanaProgramError] = useState<string | null>(null);
  const [endpointInputs, setEndpointInputs] = useState<EndpointInputs>(emptyEndpointInputs);
  const [endpointErrors, setEndpointErrors] = useState<EndpointErrors>({});
  const runtimeEndpoints = useRuntimeEndpoints();

  const chain = getSupportedChain(activeChainId);
  const chainName = chain ? `${chain.name} (${chain.id})` : `#${activeChainId}`;
  const samples = resolvedDeployment.samples;
  const activeSettingsFamily: ChainFamily = settingsFamily ?? chainFamily;

  useEffect(() => {
    if (!open) return;
    const contracts = resolvedDeployment.contracts;
    setInputs({
      core: contracts?.core ?? "",
      pool: contracts?.pool ?? "",
      socialMultisigResolver: contracts?.socialMultisigResolver ?? "",
      chainlinkPriceResolver: contracts?.chainlinkPriceResolver ?? "",
      optimisticBondResolver: contracts?.optimisticBondResolver ?? "",
      order: contracts?.order ?? "",
      nativeRouter: contracts?.nativeRouter ?? "",
    });
    setInputErrors({});
    setFaucetError(null);
    setUsdcInput(samples?.usdc ?? "");
    setWethInput(samples?.weth ?? "");
    setFeedInput(samples?.ethUsdFeed ?? "");
  }, [open, activeChainId, resolvedDeployment.contracts, samples?.usdc, samples?.weth, samples?.ethUsdFeed]);

  useEffect(() => {
    if (!open) return;
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [open, onClose]);

  useEffect(() => {
    if (open) setSettingsFamily(null);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    setSolanaProgramInput(resolvedSolanaDeployment.programId ?? "");
    setSolanaProgramError(null);
  }, [open, activeCluster, resolvedSolanaDeployment.programId]);

  useEffect(() => {
    if (!open) return;
    const stored = readStoredEndpointOverrides();
    setEndpointInputs({
      companionUrl: stored.companionUrl ?? runtimeEndpoints.companionUrl ?? "",
      ipfsGatewayUrl: stored.ipfsGatewayUrl ?? runtimeEndpoints.ipfsGatewayUrl ?? "",
      evmPaymasterUrl: stored.evmPaymasterUrl ?? runtimeEndpoints.evmPaymasterUrl ?? "",
      pythHermesUrl: stored.pythHermesUrl ?? runtimeEndpoints.pythHermesUrl ?? "",
    });
    setEndpointErrors({});
  }, [
    open,
    runtimeEndpoints.companionUrl,
    runtimeEndpoints.ipfsGatewayUrl,
    runtimeEndpoints.evmPaymasterUrl,
    runtimeEndpoints.pythHermesUrl,
  ]);

  const usdcAddress = parseAddressField(usdcInput);
  const wethAddress = parseAddressField(wethInput);
  const feedAddress = open ? parseAddressField(feedInput) : null;
  const feed = useChainlinkFeed(feedAddress, activeChainId);
  const feedMatchesInput = Boolean(
    feedAddress && feed.feedAddress?.toLowerCase() === feedAddress.toLowerCase(),
  );
  const feedReady = Boolean(feedAddress && feedMatchesInput && !feed.isLoading);
  const feedDecimals = feedReady ? feed.decimals : null;

  const missingKeys = useMemo(
    () => new Set(bytecodeStatus.missing.map((item) => item.key)),
    [bytecodeStatus.missing],
  );

  const showFaucet =
    activeChainId === 31337 ||
    Boolean(samples?.usdc || samples?.weth || samples?.ethUsdFeed);

  const handleSave = () => {
    const errors: OverrideErrors = {};
    const parsed: Partial<ChainContracts> = {};
    for (const key of REQUIRED_CONTRACT_KEYS) {
      const addressValue = parseAddressField(inputs[key]);
      if (!addressValue) {
        errors[key] = dict.common.invalidInput;
      } else {
        parsed[key] = addressValue;
      }
    }
    const optimisticInput = inputs.optimisticBondResolver.trim();
    if (optimisticInput !== "") {
      const parsedOptimistic = parseAddressField(optimisticInput);
      if (!parsedOptimistic) {
        errors.optimisticBondResolver = dict.common.invalidInput;
      } else {
        parsed.optimisticBondResolver = parsedOptimistic;
      }
    }
    for (const key of ["order", "nativeRouter"] as const) {
      const optionalInput = inputs[key].trim();
      if (optionalInput !== "") {
        const parsedOptional = parseAddressField(optionalInput);
        if (!parsedOptional) {
          errors[key] = dict.common.invalidInput;
        } else {
          parsed[key] = parsedOptional;
        }
      }
    }
    setInputErrors(errors);
    if (Object.keys(errors).length > 0) return;
    setChainOverride(activeChainId, parsed as ChainContracts);
    recheckBytecode();
  };

  const handleSaveEndpoints = () => {
    const errors: EndpointErrors = {};
    const overrides: RuntimeEndpointOverrides = {};
    for (const key of ENDPOINT_KEYS) {
      const raw = endpointInputs[key].trim();
      if (raw === "") {
        overrides[key] = null;
      } else if (HTTP_URL_PATTERN.test(raw)) {
        overrides[key] = raw;
      } else {
        errors[key] = dict.common.invalidInput;
      }
    }
    setEndpointErrors(errors);
    if (Object.keys(errors).length > 0) return;
    writeRuntimeEndpoints(
      withPreservedAutoPublishTerms(overrides, readStoredEndpointOverrides()),
    );
  };

  const handleResetEndpoints = () => {
    const existing = readStoredEndpointOverrides();
    if (typeof existing.autoPublishTerms === "boolean") {
      writeRuntimeEndpoints({ autoPublishTerms: existing.autoPublishTerms });
    } else {
      clearRuntimeEndpoints();
    }
    setEndpointErrors({});
    setEndpointInputs(emptyEndpointInputs());
  };

  const handleClear = () => {
    if (!resolvedDeployment.isCustomOverride) return;
    clearChainOverride(activeChainId);
    recheckBytecode();
  };

  const handleSaveSolanaProgram = () => {
    const parsed = parseSolanaPubkey(solanaProgramInput);
    if (parsed === null) {
      setSolanaProgramError(dict.solana.tx.invalidPubkey);
      return;
    }
    setSolanaProgramError(null);
    setSolanaProgramInput(parsed);
    setClusterOverride(activeCluster, { programId: parsed });
    void refreshProgramImmutability();
  };

  const handleClearSolanaProgram = () => {
    setSolanaProgramError(null);
    clearClusterOverride(activeCluster);
  };

  const solanaImmutabilityLabel =
    programImmutability === null ||
    programImmutability.checking ||
    programImmutability.rpcError !== null ||
    !programImmutability.exists
      ? dict.solana.program.notChecked
      : programImmutability.isImmutable
        ? dict.solana.program.immutableYes
        : dict.solana.program.immutableNo;

  const handleMint = async (kind: "usdc" | "weth") => {
    setFaucetError(null);
    setLastTxHash(null);
    const tokenAddress = kind === "usdc" ? usdcAddress : wethAddress;
    const decimals = kind === "usdc" ? 6 : 18;
    const amountInput = kind === "usdc" ? usdcAmount : wethAmount;
    if (!tokenAddress) {
      setFaucetError(dict.common.invalidInput);
      return;
    }
    if (!address) {
      setFaucetError(dict.wallet.connect);
      return;
    }
    if (!walletClient || !publicClient) {
      setFaucetError(dict.wallet.connect);
      return;
    }
    const amount = parseTokenAmount(amountInput, decimals);
    if (amount === null || amount <= 0n) {
      setFaucetError(dict.common.invalidInput);
      return;
    }
    setPendingAction(`mint-${kind}`);
    try {
      const hash = await simulateAndWriteContract(publicClient, walletClient, {
        account: address,
        address: tokenAddress,
        abi: LOCAL_DEV_ERC20_ABI,
        functionName: "mint",
        args: [address, amount],
      });
      await waitForSuccessfulReceipt(publicClient, hash);
      setLastTxHash(hash);
      await refreshChainTimestamp();
    } catch (error) {
      setFaucetError(decodeOpenBetError(error, "core", dict));
    } finally {
      setPendingAction(null);
    }
  };

  const handlePushRound = async () => {
    setFaucetError(null);
    setLastTxHash(null);
    if (!feedAddress || !feedReady || feedDecimals === null) {
      setFaucetError(
        feedAddress && (feed.isLoading || !feedMatchesInput)
          ? dict.common.loading
          : dict.common.invalidInput,
      );
      return;
    }
    if (!address) {
      setFaucetError(dict.wallet.connect);
      return;
    }
    if (!walletClient || !publicClient) {
      setFaucetError(dict.wallet.connect);
      return;
    }
    const parsedPrice = parseTokenAmount(priceInput, feedDecimals);
    if (parsedPrice === null || parsedPrice <= 0n || parsedPrice > MAX_INT256) {
      setFaucetError(dict.common.invalidInput);
      return;
    }
    setPendingAction("push-round");
    try {
      const hash = await simulateAndWriteContract(publicClient, walletClient, {
        account: address,
        address: feedAddress,
        abi: LOCAL_DEV_AGGREGATOR_ABI,
        functionName: "pushRound",
        args: [parsedPrice],
      });
      await waitForSuccessfulReceipt(publicClient, hash);
      setLastTxHash(hash);
      feed.refresh();
      await refreshChainTimestamp();
    } catch (error) {
      setFaucetError(decodeOpenBetError(error, "core", dict));
    } finally {
      setPendingAction(null);
    }
  };

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/50 p-4 backdrop-blur-sm sm:items-center"
      role="dialog"
      aria-modal="true"
      aria-label={dict.nav.settings}
      onMouseDown={(event) => {
        if (event.currentTarget === event.target) onClose();
      }}
    >
      <div className="my-auto w-full max-w-3xl rounded-2xl border border-[var(--border)] bg-[var(--surface-elevated)] shadow-[0_24px_64px_rgba(0,0,0,0.24)]">
        {/* A plain div: a <header> here would add a second banner landmark. */}
        <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-5 py-4">
          <div>
            <h2 className="text-base font-semibold tracking-tight">{dict.nav.settings}</h2>
            <p className="font-mono-tabular text-xs text-[var(--muted)]">
              {activeSettingsFamily === "evm" ? chainName : dict.solana.clusters[activeCluster]}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={dict.common.close}
            className="rounded-full border border-[var(--border)] p-2 text-[var(--muted)] outline-none transition hover:border-[var(--border-strong)] hover:text-[var(--fg)] focus-visible:ring-2 focus-visible:ring-[var(--border-strong)]"
          >
            <X aria-hidden className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-6 p-5">
          <div
            className="flex w-fit items-center gap-0.5 rounded-full border border-[var(--border)] bg-[var(--surface)] p-0.5"
            role="group"
            aria-label={dict.family.label}
          >
            {(["evm", "solana"] as const).map((family) => {
              const active = activeSettingsFamily === family;
              return (
                <button
                  key={family}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setSettingsFamily(family)}
                  className={`rounded-full px-4 py-1.5 text-xs font-medium outline-none transition focus-visible:ring-2 focus-visible:ring-[var(--border-strong)] ${
                    active
                      ? "bg-[var(--surface-elevated)] text-[var(--fg)] shadow-[0_1px_2px_rgba(0,0,0,0.12)] dark:bg-[var(--border)]"
                      : "text-[var(--muted)] hover:text-[var(--fg)]"
                  }`}
                >
                  {family === "evm" ? dict.family.evm : dict.family.solana}
                </button>
              );
            })}
          </div>

          {activeSettingsFamily === "evm" ? (
            <>
              <section className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold tracking-tight">
                    {dict.wallet.chain}
                  </h3>
                  <StatusPill>{resolvedDeployment.source}</StatusPill>
                </div>
                <dl>
                  {DISPLAY_CONTRACT_KEYS.map((key) => {
                    const contractAddress = resolvedDeployment.contracts?.[key];
                    const missing = missingKeys.has(key);
                    return (
                      <DataRow key={key} label={key}>
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className={missing ? "text-[var(--muted)] line-through" : ""}>
                            {contractAddress ?? dict.common.none}
                          </span>
                          <div className="flex items-center gap-2">
                            {missing ? (
                              <StatusPill tone="no">{dict.common.notFound}</StatusPill>
                            ) : null}
                            {bytecodeStatus.checking ? (
                              <span className="text-[10px] text-[var(--muted)]">
                                {dict.common.loading}
                              </span>
                            ) : null}
                            {contractAddress ? (
                              <CopyButton
                                value={contractAddress}
                                label={dict.common.copy}
                                className={SMALL_BUTTON_CLASS}
                              />
                            ) : null}
                          </div>
                        </div>
                      </DataRow>
                    );
                  })}
                  {samples?.weth9 ? (
                    <DataRow label="WETH9">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span>{samples.weth9}</span>
                        <CopyButton
                          value={samples.weth9}
                          label={dict.common.copy}
                          className={SMALL_BUTTON_CLASS}
                        />
                      </div>
                    </DataRow>
                  ) : null}
                </dl>
              </section>

              <section className="space-y-4 border-t border-[var(--border-subtle)] pt-5">
                <h3 className="text-sm font-semibold tracking-tight">
                  {dict.resolvers.custom.addressLabel}
                </h3>
                <div className="grid gap-3 sm:grid-cols-2">
                  {REQUIRED_CONTRACT_KEYS.map((key) => (
                    <Field
                      key={key}
                      label={`${key} · ${dict.common.address}`}
                      error={inputErrors[key]}
                    >
                      <input
                        type="text"
                        value={inputs[key]}
                        onChange={(event) =>
                          setInputs((previous) => ({ ...previous, [key]: event.target.value }))
                        }
                        spellCheck={false}
                        autoComplete="off"
                        className={`${INPUT_CLASS} font-mono-tabular`}
                      />
                    </Field>
                  ))}
                  <Field
                    label={`optimisticBondResolver · ${dict.common.address} (${dict.common.optional})`}
                    error={inputErrors.optimisticBondResolver}
                  >
                    <input
                      type="text"
                      value={inputs.optimisticBondResolver}
                      onChange={(event) =>
                        setInputs((previous) => ({
                          ...previous,
                          optimisticBondResolver: event.target.value,
                        }))
                      }
                      spellCheck={false}
                      autoComplete="off"
                      className={`${INPUT_CLASS} font-mono-tabular`}
                    />
                  </Field>
                  <Field
                    label={`order · ${dict.common.address} (${dict.common.optional})`}
                    error={inputErrors.order}
                  >
                    <input
                      type="text"
                      value={inputs.order}
                      onChange={(event) =>
                        setInputs((previous) => ({
                          ...previous,
                          order: event.target.value,
                        }))
                      }
                      spellCheck={false}
                      autoComplete="off"
                      className={`${INPUT_CLASS} font-mono-tabular`}
                    />
                  </Field>
                  <Field
                    label={`nativeRouter · ${dict.common.address} (${dict.common.optional})`}
                    error={inputErrors.nativeRouter}
                  >
                    <input
                      type="text"
                      value={inputs.nativeRouter}
                      onChange={(event) =>
                        setInputs((previous) => ({
                          ...previous,
                          nativeRouter: event.target.value,
                        }))
                      }
                      spellCheck={false}
                      autoComplete="off"
                      className={`${INPUT_CLASS} font-mono-tabular`}
                    />
                  </Field>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <button type="button" onClick={handleSave} className={PRIMARY_BUTTON_CLASS}>
                    {dict.common.confirm}
                  </button>
                  <button
                    type="button"
                    onClick={handleClear}
                    disabled={!resolvedDeployment.isCustomOverride}
                    className={SECONDARY_BUTTON_CLASS}
                  >
                    {dict.resolvers.socialMultisig.removeWitness}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      recheckBytecode();
                    }}
                    className={SECONDARY_BUTTON_CLASS}
                  >
                    {dict.common.refresh}
                  </button>
                </div>
              </section>

              {showFaucet ? (
                <section className="space-y-4 border-t border-[var(--border-subtle)] pt-5">
                  <h3 className="text-sm font-semibold tracking-tight">LocalDevERC20</h3>
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="space-y-3 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4">
                      <p className="font-mono-tabular text-xs font-semibold">mUSDC</p>
                      <Field label={`${dict.common.token} · ${dict.common.address}`}>
                        <input
                          type="text"
                          value={usdcInput}
                          onChange={(event) => setUsdcInput(event.target.value)}
                          spellCheck={false}
                          autoComplete="off"
                          className={`${INPUT_CLASS} font-mono-tabular`}
                        />
                      </Field>
                      <Field label={dict.common.amount}>
                        <input
                          type="text"
                          inputMode="decimal"
                          value={usdcAmount}
                          onChange={(event) => setUsdcAmount(event.target.value)}
                          className={`${INPUT_CLASS} font-mono-tabular`}
                        />
                      </Field>
                      <button
                        type="button"
                        disabled={
                          pendingAction !== null ||
                          !address ||
                          !walletClient ||
                          !publicClient ||
                          !usdcAddress
                        }
                        onClick={() => void handleMint("usdc")}
                        className={`${PRIMARY_BUTTON_CLASS} w-full`}
                      >
                        {pendingAction === "mint-usdc" ? <Spinner /> : null}
                        mint
                      </button>
                    </div>

                    <div className="space-y-3 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4">
                      <p className="font-mono-tabular text-xs font-semibold">mWETH</p>
                      <Field label={`${dict.common.token} · ${dict.common.address}`}>
                        <input
                          type="text"
                          value={wethInput}
                          onChange={(event) => setWethInput(event.target.value)}
                          spellCheck={false}
                          autoComplete="off"
                          className={`${INPUT_CLASS} font-mono-tabular`}
                        />
                      </Field>
                      <Field label={dict.common.amount}>
                        <input
                          type="text"
                          inputMode="decimal"
                          value={wethAmount}
                          onChange={(event) => setWethAmount(event.target.value)}
                          className={`${INPUT_CLASS} font-mono-tabular`}
                        />
                      </Field>
                      <button
                        type="button"
                        disabled={
                          pendingAction !== null ||
                          !address ||
                          !walletClient ||
                          !publicClient ||
                          !wethAddress
                        }
                        onClick={() => void handleMint("weth")}
                        className={`${PRIMARY_BUTTON_CLASS} w-full`}
                      >
                        {pendingAction === "mint-weth" ? <Spinner /> : null}
                        mint
                      </button>
                    </div>
                  </div>

                  <div className="space-y-3 border-t border-[var(--border-subtle)] pt-5">
                    <h3 className="text-sm font-semibold tracking-tight">
                      LocalDevAggregatorV3
                    </h3>
                    <Field label={dict.resolvers.chainlinkPrice.feedAddressLabel}>
                      <input
                        type="text"
                        value={feedInput}
                        onChange={(event) => setFeedInput(event.target.value)}
                        spellCheck={false}
                        autoComplete="off"
                        className={`${INPUT_CLASS} font-mono-tabular`}
                      />
                    </Field>
                    <div className="space-y-1 text-xs text-[var(--muted)]">
                      {feedAddress && (feed.isLoading || !feedMatchesInput) ? (
                        <p>{dict.common.loading}</p>
                      ) : null}
                      {feedReady && feed.isError ? <p>{dict.common.invalidInput}</p> : null}
                      {feedReady && feedDecimals !== null ? (
                        <>
                          <p>
                            <span>{dict.resolvers.chainlinkPrice.feedSymbolLabel}: </span>
                            <span className="font-mono-tabular">{feed.symbol}</span>
                          </p>
                          <p>
                            <span>{dict.resolvers.chainlinkPrice.decimalsLabel}: </span>
                            <span className="font-mono-tabular">{feedDecimals}</span>
                          </p>
                        </>
                      ) : null}
                      {feedReady && feed.latestRound && feedDecimals !== null ? (
                        <p className="font-mono-tabular">
                          {formatTemplate(dict.resolvers.chainlinkPrice.foundRound, {
                            roundId: feed.latestRound.roundId.toString(),
                            answer: formatTokenAmount(feed.latestRound.answer, feedDecimals),
                            updatedAt: formatUtcTimestamp(feed.latestRound.updatedAt),
                          })}
                        </p>
                      ) : null}
                    </div>
                    <Field label={dict.resolvers.chainlinkPrice.targetPriceLabel}>
                      <input
                        type="text"
                        inputMode="decimal"
                        value={priceInput}
                        onChange={(event) => setPriceInput(event.target.value)}
                        className={`${INPUT_CLASS} font-mono-tabular`}
                      />
                    </Field>
                    <button
                      type="button"
                      disabled={
                        pendingAction !== null ||
                        !address ||
                        !walletClient ||
                        !publicClient ||
                        !feedAddress ||
                        !feedReady ||
                        feedDecimals === null
                      }
                      onClick={() => void handlePushRound()}
                      className={PRIMARY_BUTTON_CLASS}
                    >
                      {pendingAction === "push-round" ? <Spinner /> : null}
                      pushRound
                    </button>
                  </div>

                  {!address ? (
                    <p className="text-xs text-[var(--muted)]">{dict.wallet.connect}</p>
                  ) : null}
                  {faucetError ? <InlineAlert tone="strong">{faucetError}</InlineAlert> : null}
                  {lastTxHash ? (
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3.5 py-2.5 text-xs">
                      <span className="break-all font-mono-tabular">
                        {shortenAddress(lastTxHash, 12, 10)}
                      </span>
                      <CopyButton value={lastTxHash} label={dict.common.copy} />
                    </div>
                  ) : null}
                </section>
              ) : null}
            </>
          ) : (
            <>
              <section className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold tracking-tight">
                    {dict.solana.program.overrideTitle}
                  </h3>
                  <StatusPill>{resolvedSolanaDeployment.source}</StatusPill>
                </div>
                <p className="text-xs text-[var(--muted)]">
                  {dict.solana.program.overrideDescription}
                </p>
                <dl>
                  <DataRow label={dict.solana.program.clusterLabel}>
                    <span>{dict.solana.clusters[activeCluster]}</span>
                  </DataRow>
                  <DataRow label={dict.solana.program.overrideSourceLabel}>
                    <span>{resolvedSolanaDeployment.source}</span>
                  </DataRow>
                  <DataRow label={dict.solana.program.programIdLabel}>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span>{resolvedSolanaDeployment.programId ?? dict.common.none}</span>
                      {resolvedSolanaDeployment.programId ? (
                        <CopyButton
                          value={resolvedSolanaDeployment.programId}
                          label={dict.common.copy}
                          className={SMALL_BUTTON_CLASS}
                        />
                      ) : null}
                    </div>
                  </DataRow>
                  <DataRow label={dict.solana.program.immutabilityLabel}>
                    <span>{solanaImmutabilityLabel}</span>
                  </DataRow>
                  <DataRow label={dict.solana.program.upgradeAuthorityLabel}>
                    <span>{programImmutability?.upgradeAuthority ?? dict.common.none}</span>
                  </DataRow>
                  {(resolvedSolanaDeployment.legacyProgramIds ?? []).length > 0 ? (
                    <DataRow label={`${dict.solana.program.programIdLabel} (v1.0)`}>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span>{(resolvedSolanaDeployment.legacyProgramIds ?? []).join(", ")}</span>
                        <CopyButton
                          value={(resolvedSolanaDeployment.legacyProgramIds ?? []).join(", ")}
                          label={dict.common.copy}
                          className={SMALL_BUTTON_CLASS}
                        />
                      </div>
                    </DataRow>
                  ) : null}
                </dl>
              </section>

              <section className="space-y-4 border-t border-[var(--border-subtle)] pt-5">
                <Field
                  label={dict.solana.program.overrideProgramIdLabel}
                  error={solanaProgramError}
                >
                  <input
                    type="text"
                    value={solanaProgramInput}
                    onChange={(event) => setSolanaProgramInput(event.target.value)}
                    spellCheck={false}
                    autoComplete="off"
                    className={`${INPUT_CLASS} font-mono-tabular`}
                  />
                </Field>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={handleSaveSolanaProgram}
                    className={PRIMARY_BUTTON_CLASS}
                  >
                    {dict.solana.program.overrideSaveAction}
                  </button>
                  <button
                    type="button"
                    onClick={handleClearSolanaProgram}
                    disabled={!resolvedSolanaDeployment.isCustomOverride}
                    className={SECONDARY_BUTTON_CLASS}
                  >
                    {dict.solana.program.overrideClearAction}
                  </button>
                  <button
                    type="button"
                    onClick={() => void refreshProgramImmutability()}
                    className={SECONDARY_BUTTON_CLASS}
                  >
                    {dict.common.refresh}
                  </button>
                </div>
              </section>
            </>
          )}

          <AddressBookSection family={activeSettingsFamily} />

          <section className="space-y-4 border-t border-[var(--border-subtle)] pt-5">
            <h3 className="text-sm font-semibold tracking-tight">v1.1 Service Endpoints</h3>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field
                label={dict.v11.companionUrlLabel}
                error={endpointErrors.companionUrl}
              >
                <input
                  type="url"
                  value={endpointInputs.companionUrl}
                  placeholder="http://127.0.0.1:8787"
                  onChange={(event) =>
                    setEndpointInputs((previous) => ({
                      ...previous,
                      companionUrl: event.target.value,
                    }))
                  }
                  spellCheck={false}
                  autoComplete="off"
                  className={`${INPUT_CLASS} font-mono-tabular`}
                />
              </Field>
              <Field
                label={dict.v11.ipfsGatewayUrlLabel}
                error={endpointErrors.ipfsGatewayUrl}
              >
                <input
                  type="url"
                  value={endpointInputs.ipfsGatewayUrl}
                  placeholder="https://ipfs.io"
                  onChange={(event) =>
                    setEndpointInputs((previous) => ({
                      ...previous,
                      ipfsGatewayUrl: event.target.value,
                    }))
                  }
                  spellCheck={false}
                  autoComplete="off"
                  className={`${INPUT_CLASS} font-mono-tabular`}
                />
              </Field>
              <Field
                label={dict.v11.paymasterUrlLabel}
                error={endpointErrors.evmPaymasterUrl}
              >
                <input
                  type="url"
                  value={endpointInputs.evmPaymasterUrl}
                  onChange={(event) =>
                    setEndpointInputs((previous) => ({
                      ...previous,
                      evmPaymasterUrl: event.target.value,
                    }))
                  }
                  spellCheck={false}
                  autoComplete="off"
                  className={`${INPUT_CLASS} font-mono-tabular`}
                />
              </Field>
              <Field
                label={dict.v11.hermesUrlLabel}
                error={endpointErrors.pythHermesUrl}
              >
                <input
                  type="url"
                  value={endpointInputs.pythHermesUrl}
                  placeholder="https://hermes.pyth.network"
                  onChange={(event) =>
                    setEndpointInputs((previous) => ({
                      ...previous,
                      pythHermesUrl: event.target.value,
                    }))
                  }
                  spellCheck={false}
                  autoComplete="off"
                  className={`${INPUT_CLASS} font-mono-tabular`}
                />
              </Field>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button type="button" onClick={handleSaveEndpoints} className={PRIMARY_BUTTON_CLASS}>
                {dict.common.confirm}
              </button>
              <button type="button" onClick={handleResetEndpoints} className={SECONDARY_BUTTON_CLASS}>
                {dict.solana.wallet.clearOverride}
              </button>
            </div>
          </section>
        </div>

        <div className="flex justify-end border-t border-[var(--border-subtle)] px-5 py-4">
          <button type="button" onClick={onClose} className={SECONDARY_BUTTON_CLASS}>
            {dict.common.close}
          </button>
        </div>
      </div>
    </div>
  );
}
