import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";

import { Header } from "../components/Header";
import { Providers } from "../components/Providers";
import { PwaProvider } from "../components/PwaProvider";
import { TxToaster } from "../components/TxToaster";
import "./globals.css";

/** Static-export asset prefix; Next does not prefix metadata URLs with basePath. */
const BASE_PATH = (process.env.NEXT_PUBLIC_BASE_PATH ?? "").replace(/\/+$/, "");

export const metadata: Metadata = {
  title: "OpenBet — Permissionless Peer & Pool Settlement",
  description:
    "Adminless, immutable dual-stack EVM L2 & Solana 1v1 Core, Pari-Mutuel Pool, and Fixed-Odds Partial-Fill Order settlement.",
  applicationName: "OpenBet",
  manifest: `${BASE_PATH}/manifest.webmanifest`,
  icons: {
    icon: [
      { url: `${BASE_PATH}/favicon.ico`, sizes: "any" },
      { url: `${BASE_PATH}/icon.svg`, type: "image/svg+xml" },
      { url: `${BASE_PATH}/icons/favicon-32.png`, sizes: "32x32", type: "image/png" },
    ],
    apple: [{ url: `${BASE_PATH}/icons/apple-touch-icon.png`, sizes: "180x180" }],
  },
  appleWebApp: {
    capable: true,
    title: "OpenBet",
    statusBarStyle: "default",
  },
  formatDetection: { telephone: false },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#f8f9fa" },
    { media: "(prefers-color-scheme: dark)", color: "#09090b" },
  ],
};

const THEME_INIT_SCRIPT = `(function(){try{var t=localStorage.getItem('openbet.theme');var d=t==='dark'||(t!=='light'&&window.matchMedia('(prefers-color-scheme: dark)').matches);if(d)document.documentElement.classList.add('dark');else document.documentElement.classList.remove('dark');}catch(e){}try{var s=new URLSearchParams(window.location.search);var evm=s.has('chain')||s.has('contract')||s.has('id');var sol=s.has('cluster')||s.has('program')||s.has('market');var fam=null;if(!evm&&(s.get('family')==='solana'||(sol&&!evm)))fam='solana';else if(!sol&&(s.get('family')==='evm'||(evm&&!sol)))fam='evm';if(!fam){var saved=null;try{saved=localStorage.getItem('openbet.family.v1');}catch(e){}fam=saved==='solana'?'solana':'evm';}document.documentElement.dataset.openbetFamily=fam;}catch(e){}try{var loc=localStorage.getItem('openbet.locale');if(loc==='en'||loc==='zh-CN'||loc==='zh-TW'||loc==='ja'||loc==='ko'){document.documentElement.lang=loc;}}catch(e){}})();`;

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_INIT_SCRIPT }} />
      </head>
      <body
        className="min-h-screen antialiased"
        style={{
          paddingLeft: "env(safe-area-inset-left)",
          paddingRight: "env(safe-area-inset-right)",
        }}
      >
        <Providers>
          <PwaProvider />
          <Header />
          <main className="mx-auto w-full max-w-7xl px-4 py-6 sm:px-6 sm:py-8">{children}</main>
          <TxToaster />
        </Providers>
      </body>
    </html>
  );
}
