import type { Metadata } from "next";
import type { ReactNode } from "react";

import { Header } from "../components/Header";
import { Providers } from "../components/Providers";
import "./globals.css";

export const metadata: Metadata = {
  title: "OpenBet — Permissionless Peer & Pool Settlement",
  description: "Adminless, immutable 1v1 fixed-odds and multi-outcome pari-mutuel wagering protocol on EVM L2.",
};

const THEME_INIT_SCRIPT = `(function(){try{var t=localStorage.getItem('openbet.theme');var d=t==='dark'||(t!=='light'&&window.matchMedia('(prefers-color-scheme: dark)').matches);if(d)document.documentElement.classList.add('dark');else document.documentElement.classList.remove('dark');}catch(e){}})();`;

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_INIT_SCRIPT }} />
      </head>
      <body className="min-h-screen antialiased">
        <Providers>
          <Header />
          <main className="mx-auto w-full max-w-6xl px-4 py-6 sm:px-6">{children}</main>
        </Providers>
      </body>
    </html>
  );
}
