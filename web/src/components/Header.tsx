"use client";

import { useState } from "react";
import {
  AlertTriangle,
  ChevronDown,
  Monitor,
  Moon,
  RefreshCw,
  Settings,
  Sun,
  Wallet,
} from "lucide-react";
import { useAccount, useConnect, useDisconnect, useSwitchChain } from "wagmi";

import { SUPPORTED_CHAINS, getSupportedChain } from "../config/chains";
import { decodeOpenBetError } from "../lib/errors";
import { formatTemplate, isLocale, LOCALES, type Locale } from "../i18n";
import {
  useChainTimestamp,
  useDeploymentOverride,
  useI18n,
  useTheme,
  type ThemeMode,
} from "./Providers";
import { formatUtcTimestamp } from "./guards";
import { useNavigateQuery } from "./ui";
import { ContractSettingsModal } from "./ContractSettingsModal";

const LOCALE_SHORT_LABELS: Record<Locale, string> = {
  "zh-CN": "简体",
  "zh-TW": "繁體",
  en: "EN",
  ja: "日本語",
  ko: "한국어",
};

const THEME_OPTIONS: Array<{ mode: ThemeMode; icon: typeof Sun }> = [
  { mode: "light", icon: Sun },
  { mode: "dark", icon: Moon },
  { mode: "system", icon: Monitor },
];

function ChainTimestampBadge() {
  const { dict } = useI18n();
  const { activeChainId } = useDeploymentOverride();
  const { chainNow, refreshChainTimestamp } = useChainTimestamp(activeChainId);

  return (
    <div className="flex items-center gap-2 border border-[var(--border)] px-2 py-1 text-xs">
      <span className="font-medium uppercase tracking-wide text-[var(--muted)]">UTC</span>
      <span className="font-mono-tabular">
        {chainNow !== null
          ? formatUtcTimestamp(chainNow).replace(/ UTC$/, "")
          : dict.common.loading}
      </span>
      {chainNow !== null ? (
        <span className="hidden font-mono-tabular text-[var(--muted)] sm:inline">
          #{chainNow.toString()}
        </span>
      ) : null}
      <button
        type="button"
        onClick={() => void refreshChainTimestamp()}
        aria-label={dict.common.refresh}
        title={dict.common.refresh}
        className="text-[var(--muted)] transition-colors hover:text-[var(--fg)]"
      >
        <RefreshCw aria-hidden className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}

export function Header() {
  const { dict, locale, setLocale } = useI18n();
  const { theme, setTheme } = useTheme();
  const {
    activeChainId,
    walletChainId,
    walletOnUnsupportedChain,
    resolvedDeployment,
    clearChainOverride,
    bytecodeStatus,
    recheckBytecode,
  } = useDeploymentOverride();
  const navigateQuery = useNavigateQuery();
  const { address, isConnected } = useAccount();
  const { connectors, connectAsync, isPending: isConnecting } = useConnect();
  const { disconnect } = useDisconnect();
  const { switchChainAsync } = useSwitchChain();

  const [settingsOpen, setSettingsOpen] = useState(false);
  const [walletMenuOpen, setWalletMenuOpen] = useState(false);
  const [chainMenuOpen, setChainMenuOpen] = useState(false);
  const [headerError, setHeaderError] = useState<string | null>(null);

  const chain = getSupportedChain(activeChainId);
  const chainName = chain ? `${chain.name} (${chain.id})` : `#${activeChainId}`;

  const handleConnect = async (connector: (typeof connectors)[number]) => {
    setHeaderError(null);
    setWalletMenuOpen(false);
    try {
      await connectAsync({ connector });
    } catch (error) {
      const message = decodeOpenBetError(error, "core", dict);
      setHeaderError(error instanceof Error && /provider|connector/i.test(error.message)
        ? dict.wallet.noWallet
        : message);
    }
  };

  const handleSelectChain = async (nextChainId: (typeof SUPPORTED_CHAINS)[number]["id"]) => {
    setHeaderError(null);
    setChainMenuOpen(false);
    try {
      await switchChainAsync({ chainId: nextChainId });
    } catch (error) {
      setHeaderError(decodeOpenBetError(error, "core", dict));
    }
  };

  const handleSwitchToActiveChain = async () => {
    setHeaderError(null);
    try {
      await switchChainAsync({
        chainId: activeChainId as (typeof SUPPORTED_CHAINS)[number]["id"],
      });
    } catch (error) {
      setHeaderError(decodeOpenBetError(error, "core", dict));
    }
  };

  const handleResetOverride = () => {
    clearChainOverride(activeChainId);
  };

  return (
    <>
      <header className="sticky top-0 z-40 border-b border-[var(--border)] bg-[var(--bg)]">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center gap-3 px-4 py-3">
          <div className="flex items-center gap-2">
            <span className="text-base font-bold tracking-[0.18em]">
              {dict.meta.appName.toUpperCase()}
            </span>
            <span className="border border-[var(--border-strong)] px-1.5 py-0.5 font-mono-tabular text-[10px] font-semibold tracking-widest">
              V1
            </span>
          </div>

          <nav className="flex flex-wrap items-center gap-1" aria-label={dict.nav.home}>
            <button
              type="button"
              onClick={() => navigateQuery("")}
              className="border border-transparent px-2.5 py-1.5 text-sm font-medium text-[var(--muted)] transition-colors hover:border-[var(--border)] hover:text-[var(--fg)]"
            >
              {dict.nav.home}
            </button>
            <button
              type="button"
              onClick={() => navigateQuery("view=core")}
              className="border border-transparent px-2.5 py-1.5 text-sm font-medium text-[var(--muted)] transition-colors hover:border-[var(--border)] hover:text-[var(--fg)]"
            >
              {dict.nav.core}
            </button>
            <button
              type="button"
              onClick={() => navigateQuery("view=pool")}
              className="border border-transparent px-2.5 py-1.5 text-sm font-medium text-[var(--muted)] transition-colors hover:border-[var(--border)] hover:text-[var(--fg)]"
            >
              {dict.nav.pool}
            </button>
            <button
              type="button"
              onClick={() => setSettingsOpen(true)}
              className="inline-flex items-center gap-1.5 border border-transparent px-2.5 py-1.5 text-sm font-medium text-[var(--muted)] transition-colors hover:border-[var(--border)] hover:text-[var(--fg)]"
            >
              <Settings aria-hidden className="h-3.5 w-3.5" />
              {dict.nav.settings}
            </button>
          </nav>

          <div className="ml-auto flex flex-wrap items-center gap-2">
            <select
              aria-label={dict.meta.localeName}
              title={dict.meta.localeName}
              value={locale}
              onChange={(event) => {
                const next = event.target.value;
                if (isLocale(next)) setLocale(next);
              }}
              className="border border-[var(--border)] bg-[var(--bg)] px-2 py-1.5 text-xs text-[var(--fg)] outline-none focus:border-[var(--border-strong)]"
            >
              {LOCALES.map((item) => (
                <option key={item.code} value={item.code} title={item.nativeLabel}>
                  {LOCALE_SHORT_LABELS[item.code]}
                </option>
              ))}
            </select>

            <div
              className="flex items-center border border-[var(--border)]"
              role="group"
              aria-label={dict.theme.label}
            >
              {THEME_OPTIONS.map(({ mode, icon: Icon }) => {
                const active = theme === mode;
                const label =
                  mode === "light"
                    ? dict.theme.light
                    : mode === "dark"
                      ? dict.theme.dark
                      : dict.theme.system;
                return (
                  <button
                    key={mode}
                    type="button"
                    aria-pressed={active}
                    aria-label={label}
                    title={label}
                    onClick={() => setTheme(mode)}
                    className={`flex items-center gap-1 px-2 py-1.5 text-xs transition-colors ${
                      active
                        ? "bg-[var(--accent)] text-[var(--accent-fg)]"
                        : "text-[var(--muted)] hover:text-[var(--fg)]"
                    }`}
                  >
                    <Icon aria-hidden className="h-3.5 w-3.5" />
                    <span className="hidden lg:inline">{label}</span>
                  </button>
                );
              })}
            </div>

            <div className="relative">
              <button
                type="button"
                onClick={() => {
                  setChainMenuOpen((open) => !open);
                  setWalletMenuOpen(false);
                }}
                className={`inline-flex items-center gap-1.5 border bg-[var(--surface-elevated)] px-2.5 py-1.5 text-xs text-[var(--fg)] ${
                  walletOnUnsupportedChain
                    ? "border-[var(--border-strong)] font-semibold"
                    : "border-[var(--border)] hover:border-[var(--border-strong)]"
                }`}
              >
                {walletOnUnsupportedChain ? (
                  <AlertTriangle aria-hidden className="h-3.5 w-3.5 shrink-0" />
                ) : null}
                <span className="font-mono-tabular">{chain ? chain.name : `#${activeChainId}`}</span>
                {walletOnUnsupportedChain ? (
                  <span className="font-mono-tabular text-[var(--muted)]">
                    {`· #${walletChainId ?? "?"}`}
                  </span>
                ) : null}
                <ChevronDown aria-hidden className="h-3 w-3" />
              </button>
              {chainMenuOpen ? (
                <div className="absolute right-0 top-full z-50 mt-1 min-w-52 border border-[var(--border-strong)] bg-[var(--surface-elevated)] shadow-sm">
                  {SUPPORTED_CHAINS.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => void handleSelectChain(item.id)}
                      className={`flex w-full items-center justify-between gap-3 px-3 py-2 text-left text-xs transition-colors hover:bg-[var(--surface)] ${
                        item.id === activeChainId ? "bg-[var(--surface)] font-semibold" : ""
                      }`}
                    >
                      <span>{item.name}</span>
                      <span className="font-mono-tabular text-[var(--muted)]">{item.id}</span>
                    </button>
                  ))}
                </div>
              ) : null}
            </div>

            <ChainTimestampBadge />

            <div className="relative">
              <button
                type="button"
                onClick={() => {
                  setWalletMenuOpen((open) => !open);
                  setChainMenuOpen(false);
                }}
                className="inline-flex items-center gap-2 border border-[var(--accent)] bg-[var(--accent)] px-3 py-1.5 text-xs font-medium text-[var(--accent-fg)] transition-opacity hover:opacity-90"
              >
                <Wallet aria-hidden className="h-3.5 w-3.5" />
                {isConnected && address ? (
                  <span className="font-mono-tabular">{`${address.slice(0, 6)}…${address.slice(-4)}`}</span>
                ) : isConnecting ? (
                  <span>{dict.wallet.connecting}</span>
                ) : (
                  <span>{dict.wallet.connect}</span>
                )}
              </button>
              {walletMenuOpen ? (
                <div className="absolute right-0 top-full z-50 mt-1 w-72 border border-[var(--border-strong)] bg-[var(--surface-elevated)] p-3 shadow-sm">
                  {isConnected && address ? (
                    <div className="space-y-3">
                      <div>
                        <p className="text-xs font-medium uppercase tracking-wide text-[var(--muted)]">
                          {dict.wallet.account}
                        </p>
                        <p className="mt-1 break-all font-mono-tabular text-xs">{address}</p>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          disconnect();
                          setWalletMenuOpen(false);
                        }}
                        className="w-full border border-[var(--border-strong)] px-3 py-2 text-xs font-medium hover:bg-[var(--surface)]"
                      >
                        {dict.wallet.disconnect}
                      </button>
                    </div>
                  ) : (
                    <div className="space-y-2">
                      <p className="text-xs font-medium uppercase tracking-wide text-[var(--muted)]">
                        {dict.wallet.title}
                      </p>
                      {connectors.length === 0 ? (
                        <p className="text-xs text-[var(--muted)]">{dict.wallet.noWallet}</p>
                      ) : (
                        connectors.map((connector) => (
                          <button
                            key={connector.uid}
                            type="button"
                            disabled={isConnecting}
                            onClick={() => void handleConnect(connector)}
                            className="flex w-full items-center justify-between border border-[var(--border)] px-3 py-2 text-left text-xs hover:border-[var(--border-strong)] disabled:opacity-50"
                          >
                            <span>{connector.name}</span>
                            <span className="text-[var(--muted)]">{dict.wallet.connect}</span>
                          </button>
                        ))
                      )}
                    </div>
                  )}
                </div>
              ) : null}
            </div>
          </div>
        </div>

        {isConnected && walletOnUnsupportedChain ? (
          <div className="border-t-2 border-[var(--border-strong)] bg-[var(--surface)] px-4 py-2.5">
            <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 text-xs">
              <div className="flex min-w-0 items-start gap-2">
                <AlertTriangle aria-hidden className="mt-0.5 h-4 w-4 shrink-0" />
                <div className="min-w-0">
                  <p className="font-semibold">{dict.wallet.unsupportedChain}</p>
                  <p className="font-mono-tabular text-[var(--muted)]">
                    {`${dict.wallet.networkMismatchConnected}: #${walletChainId ?? "?"} · ${dict.wallet.networkMismatchExpected}: ${chain?.name ?? `#${activeChainId}`} (${activeChainId})`}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => void handleSwitchToActiveChain()}
                className="border border-[var(--border-strong)] px-2.5 py-1 text-xs font-medium hover:bg-[var(--bg)]"
              >
                {dict.wallet.networkMismatchAction}
              </button>
            </div>
          </div>
        ) : null}

        {headerError ? (
          <div className="border-t border-[var(--border-strong)] bg-[var(--surface)] px-4 py-2 text-xs">
            {headerError}
          </div>
        ) : null}

        {resolvedDeployment.isCustomOverride ? (
          <div className="border-t border-[var(--accent)] bg-[var(--accent)] px-4 py-2.5 text-[var(--accent-fg)]">
            <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3">
              <div className="flex min-w-0 items-start gap-2">
                <AlertTriangle aria-hidden className="mt-0.5 h-4 w-4 shrink-0" />
                <div className="min-w-0 text-xs">
                  <p className="font-semibold">{dict.wallet.customOverrideBannerTitle}</p>
                  <p className="opacity-90">
                    {formatTemplate(dict.wallet.customOverrideBannerDescription, {
                      chain: chainName,
                    })}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={handleResetOverride}
                title={dict.wallet.customOverrideBannerTitle}
                className="border border-[var(--accent-fg)] px-2.5 py-1 text-xs font-medium transition-colors hover:bg-[var(--accent-fg)] hover:text-[var(--accent)]"
              >
                {dict.resolvers.socialMultisig.removeWitness}
              </button>
            </div>
          </div>
        ) : null}

        {bytecodeStatus.missing.length > 0 ? (
          <div className="border-t-2 border-[var(--border-strong)] bg-[var(--surface)] px-4 py-2.5">
            <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 text-xs">
              <div className="flex min-w-0 items-start gap-2">
                <AlertTriangle aria-hidden className="mt-0.5 h-4 w-4 shrink-0" />
                <div className="min-w-0">
                  <p className="font-semibold">{dict.common.notFound}</p>
                  <p className="break-all font-mono-tabular text-[var(--muted)]">
                    {bytecodeStatus.missing
                      .map((item) => `${item.key}: ${item.address} · bytecode: 0x`)
                      .join(" · ")}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={recheckBytecode}
                className="inline-flex items-center gap-1.5 border border-[var(--border-strong)] px-2.5 py-1 text-xs font-medium hover:bg-[var(--bg)]"
              >
                <RefreshCw aria-hidden className="h-3 w-3" />
                {dict.common.refresh}
              </button>
            </div>
          </div>
        ) : null}

        {!resolvedDeployment.contracts ? (
          <div className="border-t border-[var(--border)] bg-[var(--surface)] px-4 py-2 text-xs">
            <div className="mx-auto flex max-w-7xl items-center justify-between gap-3">
              <span className="text-[var(--muted)]">
                {`${chainName} · ${dict.common.notFound}`}
              </span>
              <button
                type="button"
                onClick={() => setSettingsOpen(true)}
                className="border border-[var(--border-strong)] px-2 py-1 font-medium hover:bg-[var(--bg)]"
              >
                {dict.nav.settings}
              </button>
            </div>
          </div>
        ) : null}
      </header>

      <ContractSettingsModal open={settingsOpen} onClose={() => setSettingsOpen(false)} />
    </>
  );
}
