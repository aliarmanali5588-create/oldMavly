"use client";

import Link from "next/link";
import Image from "next/image";
import { ArrowUp, ArrowRight, ArrowUpRight } from "lucide-react";

export function HomeFooter() {
  const scrollToTop = () => {
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  return (
    <footer className="border-t border-border bg-white/80 pt-20 pb-10 text-foreground backdrop-blur-2xl">
      <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
        <div className="grid grid-cols-1 gap-12 border-b border-border pb-16 lg:grid-cols-12">
          {/* Brand Column */}
          <div className="max-w-sm space-y-5 lg:col-span-4">
            <Link href="/" className="group inline-flex select-none items-center gap-2.5">
              <div className="flex h-9 w-9 items-center justify-center overflow-hidden rounded-xl border border-border bg-white p-0.5 shadow-xs">
                <Image
                  src="/roundlogo.png"
                  alt="Mavly Logo"
                  width={32}
                  height={32}
                  className="h-full w-full rounded-lg object-contain"
                  referrerPolicy="no-referrer"
                />
              </div>
              <span className="text-xl font-bold tracking-tight text-foreground leading-none">
                Mavly
              </span>
            </Link>

            <p className="text-sm leading-relaxed text-muted-foreground">
              Mavly is an AI website builder that turns your ideas into beautiful, functional
              websites. Describe what you want, edit visually, and publish in seconds.
            </p>

            <div className="pt-1">
              <Link
                href="/dashboard"
                className="mavly-btn-primary px-5 py-2.5 text-xs font-semibold"
                aria-label="Launch Mavly Builder"
              >
                <span>Launch Builder</span>
                <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
              </Link>
            </div>
          </div>

          {/* Link Columns */}
          <div className="grid grid-cols-2 gap-8 text-sm sm:grid-cols-4 lg:col-span-8">
            <div className="flex flex-col gap-3.5">
              <span className="text-[11px] font-bold uppercase tracking-wider text-foreground">
                Product
              </span>
              <nav className="flex flex-col gap-2.5 text-[13px]">
                <Link
                  href="/features"
                  className="inline-flex items-center gap-1 text-muted-foreground transition-colors hover:text-[var(--brand-blue)]"
                >
                  <span>Features</span>
                </Link>
                <Link
                  href="/templates"
                  className="inline-flex items-center gap-1 text-muted-foreground transition-colors hover:text-[var(--brand-blue)]"
                >
                  <span>Templates</span>
                </Link>
                <Link
                  href="/pricing"
                  className="inline-flex items-center gap-1 text-muted-foreground transition-colors hover:text-[var(--brand-blue)]"
                >
                  <span>Pricing</span>
                </Link>
                <Link
                  href="/integrations"
                  className="inline-flex items-center gap-1 text-muted-foreground transition-colors hover:text-[var(--brand-blue)]"
                >
                  <span>Integrations</span>
                </Link>
                <Link
                  href="/changelog"
                  className="inline-flex items-center gap-1 text-muted-foreground transition-colors hover:text-[var(--brand-blue)]"
                >
                  <span>Changelog</span>
                </Link>
              </nav>
            </div>

            <div className="flex flex-col gap-3.5">
              <span className="text-[11px] font-bold uppercase tracking-wider text-foreground">
                Resources
              </span>
              <nav className="flex flex-col gap-2.5 text-[13px]">
                <Link
                  href="/docs"
                  className="text-muted-foreground transition-colors hover:text-[var(--brand-blue)]"
                >
                  Documentation
                </Link>
                <Link
                  href="/tutorials"
                  className="text-muted-foreground transition-colors hover:text-[var(--brand-blue)]"
                >
                  Tutorials
                </Link>
                <Link
                  href="/blog"
                  className="text-muted-foreground transition-colors hover:text-[var(--brand-blue)]"
                >
                  Blog
                </Link>
                <Link
                  href="/faq"
                  className="text-muted-foreground transition-colors hover:text-[var(--brand-blue)]"
                >
                  FAQs
                </Link>
              </nav>
            </div>

            <div className="flex flex-col gap-3.5">
              <span className="text-[11px] font-bold uppercase tracking-wider text-foreground">
                Company
              </span>
              <nav className="flex flex-col gap-2.5 text-[13px]">
                <Link
                  href="/about"
                  className="text-muted-foreground transition-colors hover:text-[var(--brand-blue)]"
                >
                  About Mavly
                </Link>
                <Link
                  href="/contact"
                  className="text-muted-foreground transition-colors hover:text-[var(--brand-blue)]"
                >
                  Contact
                </Link>
                <Link
                  href="/careers"
                  className="text-muted-foreground transition-colors hover:text-[var(--brand-blue)]"
                >
                  Careers
                </Link>
              </nav>
            </div>

            <div className="flex flex-col gap-3.5">
              <span className="text-[11px] font-bold uppercase tracking-wider text-foreground">
                Support &amp; Legal
              </span>
              <nav className="flex flex-col gap-2.5 text-[13px]">
                <Link
                  href="/support"
                  className="inline-flex items-center gap-1 font-medium text-muted-foreground transition-colors hover:text-[var(--brand-blue)]"
                >
                  <span>Help &amp; Support</span>
                  <ArrowUpRight className="h-3.5 w-3.5 opacity-60" aria-hidden="true" />
                </Link>
                <Link
                  href="/terms"
                  className="text-muted-foreground transition-colors hover:text-[var(--brand-blue)]"
                >
                  Terms of Service
                </Link>
                <Link
                  href="/privacy"
                  className="text-muted-foreground transition-colors hover:text-[var(--brand-blue)]"
                >
                  Privacy Policy
                </Link>
              </nav>
            </div>
          </div>
        </div>

        {/* Legal & Back-to-top bar */}
        <div className="flex flex-col items-center justify-between gap-4 pt-8 text-xs text-muted-foreground sm:flex-row">
          <div>© {new Date().getFullYear()} Mavly. All rights reserved.</div>
          <button
            type="button"
            onClick={scrollToTop}
            className="mavly-btn-secondary px-4 py-2 text-xs font-medium"
            aria-label="Back to top"
          >
            <span>Back to top</span>
            <ArrowUp className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>

        {/* Oversized Mavly wordmark */}
        <div className="mt-10 overflow-hidden select-none pt-4 text-center" aria-hidden="true">
          <p className="text-[clamp(4.25rem,17vw,12rem)] font-bold leading-[0.86] tracking-[-0.045em] text-black/[0.06]">
            Mavly
          </p>
        </div>
      </div>
    </footer>
  );
}
