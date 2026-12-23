export interface EvmMobileWalletDeepLinks {
  metamask: string;
  coinbase: string;
  rainbow: string;
  /** Non-enumerable aliases for camelCase and URL-suffixed consumers. */
  readonly metaMask?: string;
  readonly coinbaseWallet?: string;
  readonly rainbowWallet?: string;
  readonly metamaskUrl?: string;
  readonly metaMaskUrl?: string;
  readonly coinbaseUrl?: string;
  readonly coinbaseWalletUrl?: string;
  readonly rainbowUrl?: string;
}

export interface SolanaMobileWalletDeepLinks {
  phantom: string;
  solflare: string;
  readonly phantomUrl?: string;
  readonly solflareUrl?: string;
}

function assertHttpUrl(value: string, label: string): { url: URL; raw: string } {
  if (typeof value !== "string") {
    throw new RangeError(`${label} must be an http(s) URL`);
  }
  const raw = value.trim();
  if (!raw) throw new RangeError(`${label} must be an http(s) URL`);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new RangeError(`${label} must be an http(s) URL`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new RangeError(`${label} must use the http: or https: protocol`);
  }
  return { url, raw };
}

function defineHiddenAlias<T extends object>(target: T, key: string, value: string): void {
  try {
    Object.defineProperty(target, key, {
      value,
      enumerable: false,
      configurable: true,
    });
  } catch {
    // Ignore non-extensible targets; canonical lowercase keys remain.
  }
}

/**
 * Pure mobile user-agent detector used to surface mobile wallet deep links.
 * When `ua` is omitted it reads `navigator.userAgent` when available.
 */
export function isMobileUserAgent(ua?: string): boolean {
  let candidate = ua;
  if (candidate === undefined) {
    const navigatorLike = (
      globalThis as {
        navigator?: { userAgent?: string; maxTouchPoints?: number };
      }
    ).navigator;
    candidate = navigatorLike?.userAgent;
    if (!candidate && (navigatorLike?.maxTouchPoints ?? 0) > 1) {
      return true;
    }
  }
  if (typeof candidate !== "string") return false;
  const trimmed = candidate.trim();
  if (!trimmed) return false;
  return /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini|Windows Phone|Mobile|Silk|Kindle/i.test(
    trimmed,
  );
}

/**
 * Builds EVM mobile wallet universal browse links. Any non-http(s) URL such as
 * `javascript:` or `data:` throws `RangeError` so untrusted query strings can
 * never be smuggled into a wallet deep link.
 */
export function buildEvmMobileWalletDeepLinks(dappUrl: string): EvmMobileWalletDeepLinks {
  const { url, raw } = assertHttpUrl(dappUrl, "dappUrl");
  const hostAndPathAndQuery = `${url.host}${url.pathname}${url.search}`;
  const encodedDappUrl = encodeURIComponent(raw);
  const links: EvmMobileWalletDeepLinks = {
    metamask: `https://metamask.app.link/dapp/${hostAndPathAndQuery}`,
    coinbase: `https://go.cb-w.com/dapp?cb_url=${encodedDappUrl}`,
    rainbow: `https://rnbwapp.com/dapp?url=${encodedDappUrl}`,
  };
  defineHiddenAlias(links, "metaMask", links.metamask);
  defineHiddenAlias(links, "coinbaseWallet", links.coinbase);
  defineHiddenAlias(links, "rainbowWallet", links.rainbow);
  defineHiddenAlias(links, "metamaskUrl", links.metamask);
  defineHiddenAlias(links, "metaMaskUrl", links.metamask);
  defineHiddenAlias(links, "coinbaseUrl", links.coinbase);
  defineHiddenAlias(links, "coinbaseWalletUrl", links.coinbase);
  defineHiddenAlias(links, "rainbowUrl", links.rainbow);
  return links;
}

/**
 * Builds Phantom and Solflare universal browse links with strict http(s)
 * validation for both the dapp URL and optional reference origin.
 */
export function buildSolanaMobileWalletDeepLinks(
  dappUrl: string,
  refOrigin?: string,
): SolanaMobileWalletDeepLinks {
  const { url, raw } = assertHttpUrl(dappUrl, "dappUrl");
  let origin: string;
  if (refOrigin !== undefined) {
    origin = assertHttpUrl(refOrigin, "refOrigin").url.origin;
  } else {
    origin = url.origin;
  }
  const encodedDappUrl = encodeURIComponent(raw);
  const encodedOrigin = encodeURIComponent(origin);
  const links: SolanaMobileWalletDeepLinks = {
    phantom: `https://phantom.app/ul/browse/${encodedDappUrl}?ref=${encodedOrigin}`,
    solflare: `https://solflare.com/ul/v1/browse/${encodedDappUrl}?ref=${encodedOrigin}`,
  };
  defineHiddenAlias(links, "phantomUrl", links.phantom);
  defineHiddenAlias(links, "solflareUrl", links.solflare);
  return links;
}
