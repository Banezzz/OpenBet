"use client";

import dynamic from "next/dynamic";
import { useSearchParams } from "next/navigation";
import { Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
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
import { SOLANA_CLUSTERS } from "../config/solana";
import { decodeOpenBetError } from "../lib/errors";
import {
  buildEvmMobileWalletDeepLinks,
  buildSolanaMobileWalletDeepLinks,
  isMobileUserAgent,
} from "../lib/mobile-wallets";
import { formatTemplate, isLocale, LOCALES, type Locale } from "../i18n";
import {
  COINBASE_WALLET_CONNECTOR_ID,
  useChainTimestamp,
  useDeploymentOverride,
  useI18n,
  useSolana,
  useTheme,
  type ChainFamily,
  type ThemeMode,
} from "./Providers";
import { formatUtcTimestamp, shortenAddress } from "./guards";
import { resolveMarketRoute, type MarketRoute } from "./market-routing";
import { InlineAlert, SMALL_BUTTON_CLASS, StatusPill, useNavigateQuery } from "./ui";

// Loaded after hydration: the badge scans the portfolio, which no first paint needs.
const EvmActionCenter = dynamic(
  () => import("./ActionCenter").then((module) => module.EvmActionCenter),
  { ssr: false, loading: () => null },
);
const SolanaActionCenter = dynamic(
  () => import("./ActionCenter").then((module) => module.SolanaActionCenter),
  { ssr: false, loading: () => null },
);

const ContractSettingsModal = dynamic(
  () => import("./ContractSettingsModal").then((module) => module.ContractSettingsModal),
  { ssr: false, loading: () => null },
);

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

type NavKey = "home" | "create" | "portfolio";
type OpenMenu = "network" | "wallet" | "actions" | null;

const NAV_QUERIES: ReadonlyArray<{ key: NavKey; query: string }> = [
  { key: "home", query: "" },
  { key: "create", query: "view=create" },
  { key: "portfolio", query: "view=portfolio" },
];

export function activeNavKey(view: MarketRoute["view"]): NavKey | null {
  if (view === "invalid") return null;
  if (view.endsWith("explorer")) return "home";
  if (
    view === "create-hub" ||
    view === "solana-create-hub" ||
    view === "core-desk" ||
    view === "pool-desk" ||
    view === "order-desk" ||
    view === "solana-core-desk" ||
    view === "solana-pool-desk" ||
    view === "solana-order-desk"
  ) {
    return "create";
  }
  if (view.includes("portfolio")) return "portfolio";
  return null;
}

const SEGMENT_GROUP_CLASS =
  "flex shrink-0 items-center gap-0.5 rounded-full border border-[var(--border)] bg-[var(--surface)] p-0.5";
const FOCUS_CLASS =
  "outline-none focus-visible:ring-2 focus-visible:ring-[var(--border-strong)]";
const POPOVER_CLASS =
  "absolute right-0 top-full z-50 mt-2 max-w-[calc(100vw-2rem)] rounded-2xl border border-[var(--border)] bg-[var(--surface-elevated)] shadow-[0_12px_32px_rgba(0,0,0,0.16)]";
const MENU_ROW_CLASS = `flex w-full items-center justify-between gap-3 rounded-xl border border-[var(--border)] px-3 py-2.5 text-left text-xs font-medium transition hover:border-[var(--border-strong)] hover:bg-[var(--surface)] disabled:opacity-50 ${FOCUS_CLASS}`;

function segmentClass(active: boolean): string {
  return `rounded-full text-xs font-medium transition ${FOCUS_CLASS} ${
    active
      ? "bg-[var(--surface-elevated)] text-[var(--fg)] shadow-[0_1px_2px_rgba(0,0,0,0.12)] dark:bg-[var(--border)]"
      : "text-[var(--muted)] hover:text-[var(--fg)]"
  }`;
}

/** Phone-only theme control: one button that cycles light → dark → system. */
function ThemeCycleButton({
  theme,
  onChange,
}: {
  theme: ThemeMode;
  onChange: (mode: ThemeMode) => void;
}) {
  const { dict } = useI18n();
  const index = Math.max(
    0,
    THEME_OPTIONS.findIndex((option) => option.mode === theme),
  );
  const Icon = THEME_OPTIONS[index].icon;
  const next = THEME_OPTIONS[(index + 1) % THEME_OPTIONS.length].mode;
  return (
    <button
      type="button"
      onClick={() => onChange(next)}
      aria-label={`${dict.theme.label}: ${dict.theme[theme]}`}
      title={`${dict.theme.label}: ${dict.theme[theme]}`}
      className={`shrink-0 rounded-full border border-[var(--border)] bg-[var(--surface-elevated)] p-2 text-[var(--muted)] transition hover:border-[var(--border-strong)] hover:text-[var(--fg)] max-sm:order-5 sm:hidden ${FOCUS_CLASS}`}
    >
      <Icon aria-hidden className="h-4 w-4" />
    </button>
  );
}

function BrandMark() {
  return (
    <svg aria-hidden="true" viewBox="0 0 28 28" className="h-7 w-7 shrink-0">
      <rect width="28" height="28" rx="8" fill="var(--accent)" />
      <path d="M13 7a7 7 0 0 0 0 14Z" fill="var(--accent-fg)" />
      <path d="M15 7a7 7 0 0 1 0 14Z" fill="var(--accent-fg)" opacity="0.45" />
    </svg>
  );
}

function NavTabs({ active }: { active: NavKey | null }) {
  const { dict } = useI18n();
  const { chainFamily } = useSolana();
  const navigateQuery = useNavigateQuery();
  const labels: Record<NavKey, string> = {
    home: dict.nav.home,
    create: dict.createHub.navLabel,
    portfolio: dict.portfolio.navLabel,
  };
  return (
    <>
      {NAV_QUERIES.map(({ key, query }) => (
        <button
          key={key}
          type="button"
          aria-current={active === key ? "page" : undefined}
          onClick={() =>
            navigateQuery(
              chainFamily === "solana" ? ["family=solana", query].filter(Boolean).join("&") : query,
            )
          }
          className={`shrink-0 whitespace-nowrap rounded-full px-3 py-1.5 text-sm font-medium transition ${FOCUS_CLASS} ${
            active === key
              ? "bg-[var(--surface)] text-[var(--fg)]"
              : "text-[var(--muted)] hover:bg-[var(--surface)] hover:text-[var(--fg)]"
          }`}
        >
          {labels[key]}
        </button>
      ))}
    </>
  );
}

/** Reads the URL, so static export requires it to sit below a Suspense boundary. */
function RoutedNavTabs() {
  const rawQuery = useSearchParams().toString();
  const active = useMemo(() => activeNavKey(resolveMarketRoute(rawQuery).view), [rawQuery]);
  return <NavTabs active={active} />;
}

/**
 * Compact chain clock. Its refresh button must stay the only control named
 * "Refresh" inside `<header>`.
 */
function ClockReadout({
  now,
  onRefresh,
  refreshTitle,
}: {
  now: bigint | null;
  onRefresh: () => Promise<void>;
  refreshTitle: string;
}) {
  const { dict } = useI18n();
  const utc = now !== null ? formatUtcTimestamp(now) : null;
  const time = utc?.match(/\d{2}:\d{2}:\d{2}/)?.[0] ?? "--:--:--";
  return (
    <>
      <span
        title={utc ? `${dict.uiV2.chainTimeLabel}: ${utc} · #${now}` : dict.uiV2.chainTimeLabel}
        className="hidden border-l border-[var(--border)] pl-2.5 font-mono-tabular text-xs text-[var(--muted)] sm:inline"
      >
        {time} UTC
      </span>
      <button
        type="button"
        onClick={() => void onRefresh()}
        aria-label={dict.common.refresh}
        title={refreshTitle}
        className={`rounded-full p-1.5 text-[var(--muted)] transition hover:bg-[var(--surface)] hover:text-[var(--fg)] ${FOCUS_CLASS}`}
      >
        <RefreshCw aria-hidden className="h-3.5 w-3.5" />
      </button>
    </>
  );
}

function SolanaClock() {
  const { dict } = useI18n();
  const { solanaClockNow, refreshSolanaClock } = useSolana();
  return (
    <ClockReadout
      now={solanaClockNow}
      onRefresh={refreshSolanaClock}
      refreshTitle={dict.solana.wallet.refreshClock}
    />
  );
}

function EvmClock() {
  const { dict } = useI18n();
  const { activeChainId } = useDeploymentOverride();
  const { chainNow, refreshChainTimestamp } = useChainTimestamp(activeChainId);
  return (
    <ClockReadout
      now={chainNow}
      onRefresh={refreshChainTimestamp}
      refreshTitle={dict.common.refresh}
    />
  );
}

function MobileWalletLinks({ links }: { links: ReadonlyArray<{ href: string; label: string }> }) {
  const { dict } = useI18n();
  return (
    <div className="space-y-2 border-t border-[var(--border-subtle)] pt-3">
      <p className="text-xs font-semibold">{dict.mobileWallets.title}</p>
      <p className="text-xs leading-relaxed text-[var(--muted)]">{dict.mobileWallets.hint}</p>
      {links.map((link) => (
        <a
          key={link.label}
          href={link.href}
          target="_blank"
          rel="noreferrer"
          className={MENU_ROW_CLASS}
        >
          <span>{link.label}</span>
          <span aria-hidden className="text-[var(--muted)]">↗</span>
        </a>
      ))}
    </div>
  );
}

function ConnectedAccount({
  label,
  account,
  disconnectLabel,
  onDisconnect,
}: {
  label: string;
  account: string;
  disconnectLabel: string;
  onDisconnect: () => void;
}) {
  return (
    <div className="space-y-3">
      <div>
        <p className="text-xs font-medium text-[var(--muted)]">{label}</p>
        <p className="mt-1 break-all font-mono-tabular text-xs">{account}</p>
      </div>
      <button type="button" onClick={onDisconnect} className={`${SMALL_BUTTON_CLASS} w-full py-2`}>
        {disconnectLabel}
      </button>
    </div>
  );
}

function SecurityNotice({
  tone,
  title,
  children,
  action,
}: {
  tone: "strong" | "warn" | "plain";
  title: ReactNode;
  children?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <InlineAlert tone={tone}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-1 basis-64 space-y-0.5">
          <p className="font-semibold">{title}</p>
          {children}
        </div>
        {action}
      </div>
    </InlineAlert>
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
  const {
    chainFamily,
    setChainFamily,
    activeCluster,
    setActiveCluster,
    resolvedSolanaDeployment,
    programImmutability,
    refreshProgramImmutability,
    clearClusterOverride,
    solanaWallet,
  } = useSolana();
  const navigateQuery = useNavigateQuery();
  const { address, isConnected } = useAccount();
  const { connectors, connectAsync, isPending: isConnecting } = useConnect();
  const { disconnect } = useDisconnect();
  const { switchChainAsync } = useSwitchChain();

  const [settingsOpen, setSettingsOpen] = useState(false);
  const [openMenu, setOpenMenu] = useState<OpenMenu>(null);
  const [headerError, setHeaderError] = useState<string | null>(null);
  const [dappUrl, setDappUrl] = useState<string | null>(null);
  const [mobileDevice, setMobileDevice] = useState(false);
  const headerRef = useRef<HTMLElement>(null);

  useEffect(() => {
    if (typeof window === "undefined") return;
    setDappUrl(window.location.href);
    setMobileDevice(isMobileUserAgent());
  }, []);

  useEffect(() => {
    if (openMenu === null) return;
    const handlePointer = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Element && headerRef.current?.contains(target)) {
        if (target.closest("[data-header-menu]")) return;
      }
      setOpenMenu(null);
    };
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpenMenu(null);
    };
    window.addEventListener("pointerdown", handlePointer);
    window.addEventListener("keydown", handleKey);
    return () => {
      window.removeEventListener("pointerdown", handlePointer);
      window.removeEventListener("keydown", handleKey);
    };
  }, [openMenu]);

  const toggleMenu = (menu: Exclude<OpenMenu, null>) => {
    setOpenMenu((current) => (current === menu ? null : menu));
  };

  const refreshDappLocation = () => {
    if (typeof window === "undefined") return;
    setDappUrl(window.location.href);
    setMobileDevice(isMobileUserAgent());
  };

  const evmMobileLinks = useMemo(() => {
    if (!dappUrl) return null;
    try {
      return buildEvmMobileWalletDeepLinks(dappUrl);
    } catch {
      return null;
    }
  }, [dappUrl]);

  const solanaMobileLinks = useMemo(() => {
    if (!dappUrl) return null;
    try {
      return buildSolanaMobileWalletDeepLinks(dappUrl);
    } catch {
      return null;
    }
  }, [dappUrl]);

  const showEvmMobileLinks =
    evmMobileLinks !== null && (connectors.length === 0 || mobileDevice);
  const showSolanaMobileLinks =
    solanaMobileLinks !== null && (solanaWallet.wallets.length === 0 || mobileDevice);

  const chain = getSupportedChain(activeChainId);
  const chainName = chain ? `${chain.name} (${chain.id})` : `#${activeChainId}`;

  const handleConnect = async (connector: (typeof connectors)[number]) => {
    setHeaderError(null);
    setOpenMenu(null);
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
    setOpenMenu(null);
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

  const handleSelectFamily = (family: ChainFamily) => {
    setHeaderError(null);
    setOpenMenu(null);
    setChainFamily(family);
    navigateQuery(family === "solana" ? "family=solana" : "");
  };

  const walletChainMismatch = chainFamily === "evm" && isConnected && walletOnUnsupportedChain;
  const programUnavailable =
    resolvedSolanaDeployment.programId !== null &&
    programImmutability !== null &&
    !programImmutability.checking &&
    programImmutability.rpcError === null &&
    (!programImmutability.exists || !programImmutability.executable);
  const mainnetUpgradeAuthority =
    activeCluster === "mainnet-beta" &&
    programImmutability !== null &&
    programImmutability.exists &&
    programImmutability.executable
      ? programImmutability.upgradeAuthority
      : null;
  const hasSecurityNotice =
    chainFamily === "evm"
      ? walletChainMismatch ||
        resolvedDeployment.isCustomOverride ||
        bytecodeStatus.missing.length > 0 ||
        !resolvedDeployment.contracts
      : resolvedSolanaDeployment.isCustomOverride ||
        resolvedSolanaDeployment.programId === null ||
        programUnavailable ||
        mainnetUpgradeAuthority !== null;

  const walletButtonClass = (connected: boolean) =>
    `inline-flex shrink-0 items-center gap-2 whitespace-nowrap rounded-full border px-3.5 py-2 text-xs font-semibold transition active:scale-[0.99] ${FOCUS_CLASS} ${
      connected
        ? "border-[var(--border)] bg-[var(--surface-elevated)] text-[var(--fg)] hover:border-[var(--border-strong)]"
        : "border-[var(--accent)] bg-[var(--accent)] text-[var(--accent-fg)] hover:opacity-90"
    }`;
  const networkButtonClass = `inline-flex min-w-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-1.5 text-xs font-medium transition hover:bg-[var(--surface)] max-sm:px-2 ${FOCUS_CLASS}`;

  return (
    <>
      <header
        ref={headerRef}
        className="relative z-40 border-b sm:sticky sm:top-0 border-[var(--border)] bg-[color-mix(in_srgb,var(--bg)_88%,transparent)] backdrop-blur-md"
      >
        <div className="mx-auto flex max-w-7xl flex-wrap items-center gap-x-1.5 px-4 max-sm:gap-y-1.5 max-sm:pb-1 sm:gap-x-4 sm:px-6 2xl:max-w-[96rem]">
          <div className="flex h-12 items-center gap-2.5 max-sm:order-1 sm:gap-3 2xl:h-14">
            <span className="flex items-center gap-2">
              <BrandMark />
              <span className="hidden text-base font-bold tracking-tight sm:inline">
                {dict.meta.appName}
              </span>
            </span>
            <div className={SEGMENT_GROUP_CLASS} role="group" aria-label={dict.family.label}>
              {(["evm", "solana"] as const).map((family) => (
                <button
                  key={family}
                  type="button"
                  aria-pressed={chainFamily === family}
                  onClick={() => handleSelectFamily(family)}
                  className={`px-3 py-1 ${segmentClass(chainFamily === family)}`}
                >
                  {family === "evm" ? dict.family.evm : dict.family.solana}
                </button>
              ))}
            </div>
          </div>

          <nav
            aria-label={dict.uiV2.primaryNavLabel}
            className="order-last -mx-1 flex h-9 w-full items-start gap-0.5 overflow-x-auto px-1 [scrollbar-width:none] 2xl:order-none 2xl:mx-0 2xl:h-14 2xl:w-auto 2xl:items-center"
          >
            <Suspense fallback={<NavTabs active={null} />}>
              <RoutedNavTabs />
            </Suspense>
          </nav>

          {/* Phones: `contents` lets the wallet join the brand row through `order`. */}
          <div className="ml-auto flex min-h-12 flex-wrap items-center justify-end gap-2 py-1 max-sm:contents 2xl:min-h-14">
            <div className="flex min-w-0 items-center gap-1 rounded-full border border-[var(--border)] bg-[var(--surface-elevated)] p-0.5 max-sm:order-3 sm:shrink-0">
              <div className="relative min-w-0" data-header-menu>
                {chainFamily === "evm" ? (
                  <button
                    type="button"
                    aria-expanded={openMenu === "network"}
                    onClick={() => toggleMenu("network")}
                    className={networkButtonClass}
                  >
                    {walletOnUnsupportedChain ? (
                      <AlertTriangle
                        aria-hidden
                        className="h-3.5 w-3.5 shrink-0 text-[var(--warn-fg)]"
                      />
                    ) : null}
                    <span className="truncate max-sm:max-w-[7.5rem]">
                      {chain ? chain.name : `#${activeChainId}`}
                    </span>
                    {walletOnUnsupportedChain ? (
                      <span className="shrink-0 font-mono-tabular text-[var(--muted)]">
                        {`· #${walletChainId ?? "?"}`}
                      </span>
                    ) : null}
                    <ChevronDown aria-hidden className="h-3 w-3 shrink-0 text-[var(--muted)]" />
                  </button>
                ) : (
                  <button
                    type="button"
                    aria-label={dict.solana.clusters.label}
                    aria-expanded={openMenu === "network"}
                    title={dict.solana.clusters.label}
                    onClick={() => toggleMenu("network")}
                    className={networkButtonClass}
                  >
                    <span className="truncate max-sm:max-w-[7.5rem]">
                      {dict.solana.clusters[activeCluster]}
                    </span>
                    <ChevronDown aria-hidden className="h-3 w-3 shrink-0 text-[var(--muted)]" />
                  </button>
                )}
                {openMenu === "network" ? (
                  <div className={`${POPOVER_CLASS} min-w-56 p-1.5 max-sm:left-0 max-sm:right-auto`}>
                    {(chainFamily === "evm"
                      ? SUPPORTED_CHAINS.map((item) => ({
                          key: item.id.toString(),
                          label: item.name,
                          detail: item.id.toString(),
                          active: item.id === activeChainId,
                          select: () => void handleSelectChain(item.id),
                        }))
                      : SOLANA_CLUSTERS.map((cluster) => ({
                          key: cluster,
                          label: dict.solana.clusters[cluster],
                          detail: null,
                          active: cluster === activeCluster,
                          select: () => {
                            setActiveCluster(cluster);
                            setOpenMenu(null);
                          },
                        }))
                    ).map((item) => (
                      <button
                        key={item.key}
                        type="button"
                        aria-current={item.active ? "true" : undefined}
                        onClick={item.select}
                        className={`flex w-full items-center justify-between gap-3 rounded-xl px-3 py-2 text-left text-xs transition hover:bg-[var(--surface)] ${FOCUS_CLASS} ${
                          item.active ? "bg-[var(--surface)] font-semibold" : ""
                        }`}
                      >
                        <span>{item.label}</span>
                        {item.detail ? (
                          <span className="font-mono-tabular text-[var(--muted)]">{item.detail}</span>
                        ) : null}
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>
              {chainFamily === "evm" ? <EvmClock /> : <SolanaClock />}
            </div>

            {/* Must stay the first <select> inside <header>. */}
            <select
              aria-label={dict.meta.localeName}
              title={dict.meta.localeName}
              value={locale}
              onChange={(event) => {
                const next = event.target.value;
                if (isLocale(next)) setLocale(next);
              }}
              className={`shrink-0 rounded-full border border-[var(--border)] bg-[var(--surface-elevated)] px-2.5 py-2 text-xs font-medium text-[var(--fg)] transition hover:border-[var(--border-strong)] max-sm:order-4 max-sm:ml-auto max-sm:px-2 ${FOCUS_CLASS}`}
            >
              {LOCALES.map((item) => (
                <option key={item.code} value={item.code} title={item.nativeLabel}>
                  {LOCALE_SHORT_LABELS[item.code]}
                </option>
              ))}
            </select>

            <ThemeCycleButton theme={theme} onChange={setTheme} />
            <div className={`${SEGMENT_GROUP_CLASS} max-sm:hidden`} role="group" aria-label={dict.theme.label}>
              {THEME_OPTIONS.map(({ mode, icon: Icon }) => (
                <button
                  key={mode}
                  type="button"
                  aria-pressed={theme === mode}
                  aria-label={dict.theme[mode]}
                  title={dict.theme[mode]}
                  onClick={() => setTheme(mode)}
                  className={`p-1.5 ${segmentClass(theme === mode)}`}
                >
                  <Icon aria-hidden className="h-3.5 w-3.5" />
                </button>
              ))}
            </div>

            <div className="empty:hidden max-sm:order-6 sm:relative" data-header-menu>
              {chainFamily === "evm" ? (
                <EvmActionCenter
                  open={openMenu === "actions"}
                  onOpenChange={(next) => setOpenMenu(next ? "actions" : null)}
                />
              ) : (
                <SolanaActionCenter
                  open={openMenu === "actions"}
                  onOpenChange={(next) => setOpenMenu(next ? "actions" : null)}
                />
              )}
            </div>

            <button
              type="button"
              onClick={() => setSettingsOpen(true)}
              aria-label={dict.nav.settings}
              title={dict.nav.settings}
              className={`relative shrink-0 rounded-full border border-[var(--border)] bg-[var(--surface-elevated)] p-2 text-[var(--muted)] transition hover:border-[var(--border-strong)] hover:text-[var(--fg)] max-sm:order-6 ${FOCUS_CLASS}`}
            >
              <Settings aria-hidden className="h-4 w-4" />
              {hasSecurityNotice ? (
                <span
                  aria-hidden
                  className="absolute right-0 top-0 h-2 w-2 rounded-full bg-[var(--warn)] ring-2 ring-[var(--bg)]"
                />
              ) : null}
            </button>

            {chainFamily === "evm" ? (
              <div className="relative max-sm:order-2 max-sm:ml-auto" data-header-menu>
                <button
                  type="button"
                  aria-expanded={openMenu === "wallet"}
                  onClick={() => {
                    refreshDappLocation();
                    toggleMenu("wallet");
                  }}
                  className={walletButtonClass(isConnected && Boolean(address))}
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
                {openMenu === "wallet" ? (
                  <div className={`${POPOVER_CLASS} w-80 p-4`}>
                    {isConnected && address ? (
                      <ConnectedAccount
                        label={dict.wallet.account}
                        account={address}
                        disconnectLabel={dict.wallet.disconnect}
                        onDisconnect={() => {
                          disconnect();
                          setOpenMenu(null);
                        }}
                      />
                    ) : (
                      <div className="space-y-2.5">
                        <p className="text-sm font-semibold">{dict.wallet.title}</p>
                        {connectors.length === 0 ? (
                          <p className="text-xs text-[var(--muted)]">{dict.wallet.noWallet}</p>
                        ) : (
                          connectors.map((connector) => (
                            <button
                              key={connector.uid}
                              type="button"
                              disabled={isConnecting}
                              onClick={() => void handleConnect(connector)}
                              className={MENU_ROW_CLASS}
                            >
                              {connector.id === COINBASE_WALLET_CONNECTOR_ID ? (
                                <span className="min-w-0 space-y-0.5">
                                  <span className="block">{connector.name}</span>
                                  <span className="block font-normal leading-relaxed text-[var(--muted)]">
                                    {dict.smartWallet.connectHint}
                                  </span>
                                </span>
                              ) : (
                                <span>{connector.name}</span>
                              )}
                              <span className="shrink-0 font-normal text-[var(--muted)]">
                                {dict.wallet.connect}
                              </span>
                            </button>
                          ))
                        )}
                        {showEvmMobileLinks && evmMobileLinks ? (
                          <MobileWalletLinks
                            links={[
                              {
                                href: evmMobileLinks.metamask,
                                label: dict.mobileWallets.openInMetaMask,
                              },
                              {
                                href: evmMobileLinks.coinbase,
                                label: dict.mobileWallets.openInCoinbaseWallet,
                              },
                              {
                                href: evmMobileLinks.rainbow,
                                label: dict.mobileWallets.openInRainbow,
                              },
                            ]}
                          />
                        ) : null}
                      </div>
                    )}
                  </div>
                ) : null}
              </div>
            ) : (
              <div className="relative max-sm:order-2 max-sm:ml-auto" data-header-menu>
                <button
                  type="button"
                  aria-expanded={openMenu === "wallet"}
                  onClick={() => {
                    refreshDappLocation();
                    toggleMenu("wallet");
                  }}
                  className={walletButtonClass(solanaWallet.publicKey !== null)}
                >
                  <Wallet aria-hidden className="h-3.5 w-3.5" />
                  {solanaWallet.publicKey ? (
                    <span className="font-mono-tabular">
                      {shortenAddress(solanaWallet.publicKey, 4, 4)}
                    </span>
                  ) : solanaWallet.isConnecting ? (
                    <span>{dict.solana.wallet.connecting}</span>
                  ) : (
                    <>
                      <span className="max-sm:hidden">{dict.solana.wallet.connect}</span>
                      {/* Phones share the brand row; the family toggle already says Solana. */}
                      <span className="sm:hidden">{dict.wallet.connect}</span>
                    </>
                  )}
                </button>
                {openMenu === "wallet" ? (
                  <div className={`${POPOVER_CLASS} w-80 p-4`}>
                    {solanaWallet.publicKey ? (
                      <ConnectedAccount
                        label={dict.solana.wallet.account}
                        account={solanaWallet.publicKey}
                        disconnectLabel={dict.solana.wallet.disconnect}
                        onDisconnect={() => {
                          void solanaWallet.disconnect();
                          setOpenMenu(null);
                        }}
                      />
                    ) : (
                      <div className="space-y-2.5">
                        <p className="text-sm font-semibold">{dict.solana.wallet.title}</p>
                        {solanaWallet.wallets.length === 0 ? (
                          <p className="text-xs text-[var(--muted)]">
                            {dict.solana.wallet.noWallet}
                          </p>
                        ) : (
                          solanaWallet.wallets.map((wallet) => (
                            <button
                              key={`${wallet.id}:${wallet.name}`}
                              type="button"
                              disabled={solanaWallet.isConnecting}
                              onClick={() => {
                                setOpenMenu(null);
                                void solanaWallet.connect(wallet.id);
                              }}
                              className={MENU_ROW_CLASS}
                            >
                              <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                                <span className="break-all">{wallet.name}</span>
                                {wallet.isWalletStandard ? (
                                  <StatusPill>Wallet Standard</StatusPill>
                                ) : null}
                              </span>
                              <span className="shrink-0 font-normal text-[var(--muted)]">
                                {dict.solana.wallet.connect}
                              </span>
                            </button>
                          ))
                        )}
                        {showSolanaMobileLinks && solanaMobileLinks ? (
                          <MobileWalletLinks
                            links={[
                              {
                                href: solanaMobileLinks.phantom,
                                label: dict.mobileWallets.openInPhantom,
                              },
                              {
                                href: solanaMobileLinks.solflare,
                                label: dict.mobileWallets.openInSolflare,
                              },
                            ]}
                          />
                        ) : null}
                        {solanaWallet.error ? (
                          <p className="text-xs text-[var(--no-fg)]">{solanaWallet.error}</p>
                        ) : null}
                      </div>
                    )}
                  </div>
                ) : null}
              </div>
            )}
          </div>
        </div>

        {headerError ? (
          <div
            role="alert"
            className="border-t border-[var(--no-border)] bg-[var(--no-soft)] py-2 text-xs font-medium text-[var(--no-fg)]"
          >
            <p className="mx-auto max-w-7xl break-words px-4 sm:px-6 2xl:max-w-[96rem]">
              {headerError}
            </p>
          </div>
        ) : null}
      </header>

      {/* Outside <header>: the recheck action below is also named "Refresh". */}
      {hasSecurityNotice ? (
        <div className="mx-auto max-w-7xl space-y-2 px-4 pt-4 sm:px-6">
          {chainFamily === "evm" ? (
            <>
              {walletChainMismatch ? (
                <SecurityNotice
                  tone="warn"
                  title={dict.wallet.unsupportedChain}
                  action={
                    <button
                      type="button"
                      onClick={() => void handleSwitchToActiveChain()}
                      className={SMALL_BUTTON_CLASS}
                    >
                      {dict.wallet.networkMismatchAction}
                    </button>
                  }
                >
                  <p className="font-mono-tabular text-xs text-[var(--muted)]">
                    {`${dict.wallet.networkMismatchConnected}: #${walletChainId ?? "?"} · ${dict.wallet.networkMismatchExpected}: ${chain?.name ?? `#${activeChainId}`} (${activeChainId})`}
                  </p>
                </SecurityNotice>
              ) : null}

              {resolvedDeployment.isCustomOverride ? (
                <SecurityNotice
                  tone="warn"
                  title={dict.wallet.customOverrideBannerTitle}
                  action={
                    <button
                      type="button"
                      onClick={handleResetOverride}
                      title={dict.wallet.customOverrideBannerTitle}
                      className={SMALL_BUTTON_CLASS}
                    >
                      {dict.resolvers.socialMultisig.removeWitness}
                    </button>
                  }
                >
                  <p className="text-xs text-[var(--muted)]">
                    {formatTemplate(dict.wallet.customOverrideBannerDescription, {
                      chain: chainName,
                    })}
                  </p>
                </SecurityNotice>
              ) : null}

              {bytecodeStatus.missing.length > 0 ? (
                <SecurityNotice
                  tone="strong"
                  title={dict.common.notFound}
                  action={
                    <button type="button" onClick={recheckBytecode} className={SMALL_BUTTON_CLASS}>
                      <RefreshCw aria-hidden className="h-3 w-3" />
                      {dict.common.refresh}
                    </button>
                  }
                >
                  <p className="break-all font-mono-tabular text-xs text-[var(--muted)]">
                    {bytecodeStatus.missing
                      .map((item) => `${item.key}: ${item.address} · bytecode: 0x`)
                      .join(" · ")}
                  </p>
                </SecurityNotice>
              ) : null}

              {!resolvedDeployment.contracts ? (
                <SecurityNotice
                  tone="plain"
                  title={`${chainName} · ${dict.common.notFound}`}
                  action={
                    <button
                      type="button"
                      onClick={() => setSettingsOpen(true)}
                      className={SMALL_BUTTON_CLASS}
                    >
                      {dict.nav.settings}
                    </button>
                  }
                />
              ) : null}
            </>
          ) : (
            <>
              {resolvedSolanaDeployment.isCustomOverride ? (
                <SecurityNotice
                  tone="warn"
                  title={dict.solana.wallet.customOverrideBannerTitle}
                  action={
                    <button
                      type="button"
                      onClick={() => clearClusterOverride(activeCluster)}
                      title={dict.solana.wallet.customOverrideBannerTitle}
                      className={SMALL_BUTTON_CLASS}
                    >
                      {dict.solana.wallet.clearOverride}
                    </button>
                  }
                >
                  <p className="text-xs text-[var(--muted)]">
                    {formatTemplate(dict.solana.wallet.customOverrideBannerDescription, {
                      cluster: dict.solana.clusters[activeCluster],
                    })}
                  </p>
                </SecurityNotice>
              ) : null}

              {resolvedSolanaDeployment.programId === null ? (
                <SecurityNotice
                  tone="plain"
                  title={dict.solana.warnings.programMissingTitle}
                  action={
                    <button
                      type="button"
                      onClick={() => setSettingsOpen(true)}
                      className={SMALL_BUTTON_CLASS}
                    >
                      {dict.nav.settings}
                    </button>
                  }
                >
                  <p className="text-xs text-[var(--muted)]">{dict.solana.explorer.noProgram}</p>
                </SecurityNotice>
              ) : null}

              {programUnavailable ? (
                <SecurityNotice
                  tone="strong"
                  title={
                    programImmutability?.exists
                      ? dict.solana.warnings.programNonExecutableTitle
                      : dict.solana.warnings.programMissingTitle
                  }
                  action={
                    <button
                      type="button"
                      onClick={() => void refreshProgramImmutability()}
                      className={SMALL_BUTTON_CLASS}
                    >
                      <RefreshCw aria-hidden className="h-3 w-3" />
                      {dict.common.refresh}
                    </button>
                  }
                >
                  <p className="text-xs text-[var(--muted)]">
                    {programImmutability?.exists
                      ? dict.solana.warnings.programNonExecutableDescription
                      : dict.solana.warnings.programMissingDescription}
                  </p>
                </SecurityNotice>
              ) : null}

              {mainnetUpgradeAuthority !== null ? (
                <SecurityNotice
                  tone="strong"
                  title={dict.solana.warnings.upgradeableProgramTitle}
                >
                  <p className="text-xs text-[var(--muted)]">
                    {dict.solana.warnings.upgradeableProgramDescription}
                  </p>
                  <p className="break-all font-mono-tabular text-xs text-[var(--muted)]">
                    {`${dict.solana.warnings.upgradeableProgramAuthorityLabel}: ${mainnetUpgradeAuthority}`}
                  </p>
                </SecurityNotice>
              ) : null}
            </>
          )}
        </div>
      ) : null}

      {settingsOpen ? (
        <ContractSettingsModal open onClose={() => setSettingsOpen(false)} />
      ) : null}
    </>
  );
}
