// src/app/layout.tsx
import React from "react";
import type { Metadata, Viewport } from "next";
import { DM_Sans, Geist_Mono } from "next/font/google";
import "./globals.css";
import { GlobalErrorCatcher } from "@/components/GlobalErrorCatcher";
import { Toaster } from "@/components/ui/sonner";
import { InsufficientCreditsModal } from "@/components/workspace/InsufficientCreditsModal";
import { PWAInitializer } from "@/components/pwa/PWAInitializer";
import { AccountRestrictionWatcher } from "@/components/AccountRestrictionWatcher";
import { AuthSessionSync } from "@/components/auth/AuthSessionSync";
import { ScrollRevealObserver } from "@/components/common/ScrollRevealObserver";

/**
 * ═══ DM SANS — Mavly Design System v1 official typography family ═══════
 */
const dmSans = DM_Sans({
  variable: "--font-dm-sans",
  subsets: ["latin"],
  weight: ["400", "500", "600", "700"],
  display: "swap",
  fallback: ["system-ui", "-apple-system", "Segoe UI", "sans-serif"],
});

const geistMono = Geist_Mono({ variable: "--font-geist-mono", subsets: ["latin"] });

export const metadata: Metadata = {
  metadataBase: new URL("https://mavly.xyz"),
  title: "Mavly — AI App Builder",
  description: "Build apps with AI. Describe what you want, preview in real-time, deploy with one click.",
  icons: {
    icon: [
      {
        url: "/darklogo/darkicon.ico",
        type: "image/x-icon",
        media: "(prefers-color-scheme: light)",
      },
      {
        url: "/lightlogo/lighicon.ico",
        type: "image/x-icon",
        media: "(prefers-color-scheme: dark)",
      },
    ],
    apple: "/darklogo/darkicon.png",
  },
  openGraph: {
    title: "Mavly — AI App Builder",
    description: "Build apps with AI. Describe what you want, preview in real-time, deploy with one click.",
    images: ["/mavly_wordmark_light.png"],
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
    <html lang="en" suppressHydrationWarning className={dmSans.variable}>
      <head>
        <link rel="manifest" href="/manifest.json" />
        <meta name="theme-color" content="#ffffff" />
      </head>
      <body className={`${dmSans.variable} ${geistMono.variable} antialiased`}>
        <GlobalErrorCatcher />
        <AccountRestrictionWatcher />
        <AuthSessionSync />
        <ScrollRevealObserver />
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
