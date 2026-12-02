// src/app/layout.tsx
import React from "react";
import type { Metadata, Viewport } from "next";
import localFont from "next/font/local";
import { Geist_Mono } from "next/font/google";
import "./globals.css";
import { GlobalErrorCatcher } from "@/components/GlobalErrorCatcher";
import { Toaster } from "@/components/ui/sonner";
import { InsufficientCreditsModal } from "@/components/workspace/InsufficientCreditsModal";
import { PWAInitializer } from "@/components/pwa/PWAInitializer";
import { AccountRestrictionWatcher } from "@/components/AccountRestrictionWatcher";
import { AuthSessionSync } from "@/components/auth/AuthSessionSync";

/**
 * ═══ INTER TIGHT — the supplied variable font ═══════════════════════════
 *
 * Served from `/public/fonts/InterTight.woff2` rather than fetched from
 * Google, because the file was supplied as the canonical reference and a
 * self-hosted copy cannot drift.
 *
 * `next/font/local` is the right loader here: it fingerprints the file,
 * emits the `@font-face` with the correct `font-display`, and exposes the
 * family through a CSS variable. The file carries `fvar`/`gvar`, so it is
 * a true variable font — one file covers 100–900 and there is no need to
 * declare a weight list.
 *
 * `adjustFontFallback: "Arial"` generates a metric-matched fallback, so the
 * layout does not shift when the real face swaps in.
 */
const interTight = localFont({
  src: [{ path: "../../public/fonts/InterTight.woff2", weight: "100 900", style: "normal" }],
  variable: "--font-inter-tight",
  display: "swap",
  fallback: ["system-ui", "-apple-system", "BlinkMacSystemFont", "Segoe UI", "sans-serif"],
  adjustFontFallback: "Arial",
});

const geistMono = Geist_Mono({ variable: "--font-geist-mono", subsets: ["latin"] });

export const metadata: Metadata = {
  metadataBase: new URL("https://mavly.xyz"),
  title: "Mavly — AI App Builder",
  description: "Build apps with AI. Describe what you want, preview in real-time, deploy with one click.",
  icons: {
    icon: [
      { url: "/favicon.ico", type: "image/x-icon" },
      { url: "/favicon-32x32.png", sizes: "32x32", type: "image/png" },
      { url: "/favicon-16x16.png", sizes: "16x16", type: "image/png" },
    ],
    shortcut: "/favicon.ico",
    apple: "/applogo/apple-touch-icon.png",
  },
  openGraph: {
    title: "Mavly — AI App Builder",
    description: "Build apps with AI. Describe what you want, preview in real-time, deploy with one click.",
    images: ["/favicon-32x32.png"],
  },
};

// SUPER IMPORTANT: NOT EDIT THE FOLLOWING 2 LINES TO FORCE NEXT.JS TO RENDER DYNAMICALLY
export const dynamic = "force-dynamic";
export const revalidate = 0;

/**
 * `viewportFit: "cover"` is what makes `env(safe-area-inset-*)` resolve to a
 * real value on a notched phone. Without it those insets are always 0 and the
 * workspace's safe-area padding silently does nothing.
 */
export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  themeColor: "#ffffff",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <link rel="manifest" href="/manifest.json" />
        <meta name="theme-color" content="#ffffff" />
      </head>
      <body className={`${interTight.variable} ${geistMono.variable} antialiased`}>
        <GlobalErrorCatcher />
        <AccountRestrictionWatcher />
        <AuthSessionSync />
        <Toaster position="top-right" richColors />
        {/*
          ⭐ MOUNTED ONCE FOR THE WHOLE APP. Running out of credits can happen on any
          screen — the dashboard creating a project, the workspace publishing one — and
          the modal listens for the event the VCaaS client raises rather than being wired
          per page. See `InsufficientCreditsModal`.
        */}
        <InsufficientCreditsModal />
        {/* PWA: service worker, branded initial splash, and honest offline banner. */}
        <PWAInitializer />
        <div className="min-h-screen flex flex-col">
          <main className="flex-1">{children}</main>
        </div>
      </body>
    </html>
  );
}
