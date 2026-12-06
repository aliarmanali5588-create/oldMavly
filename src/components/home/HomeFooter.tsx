"use client";

import Link from "next/link";
import { ArrowUp, ArrowRight, ArrowUpRight } from "lucide-react";

export function HomeFooter() {
  const scrollToTop = () => {
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  return (
    <footer className="footer bg-[var(--bg)] text-[var(--ink)]">
      <div className="container">
        {/* 1. Oversized Official Mavly Wordmark */}
        <div className="mb-10 px-2 sm:mb-14 sm:px-4">
          <Link
            href="/"
            aria-label="Mavly Home"
            className="mx-auto block w-full max-w-[1120px] rounded-2xl focus-visible:outline-2 focus-visible:outline-[var(--accent)] focus-visible:outline-offset-3"
          >
            <img
              src="/mavly_wordmark_light.png"
              alt="Mavly"
              width={2000}
              height={1000}
              className="block h-auto w-full select-none object-contain blur-[0.75px]"
            />
          </Link>
        </div>

        {/* 2. Footer Link Columns & Summary */}
        <div className="grid grid-cols-1 gap-10 border-b border-[var(--line)] pb-14 lg:grid-cols-12 lg:gap-12">
          {/* Brand Summary & Primary Action */}
          <div className="max-w-sm space-y-5 lg:col-span-4">
            <p className="text-sm leading-relaxed text-[var(--ink-3)]">
              Mavly is an AI website builder that turns your ideas into beautiful, functional
              websites. Describe what you want, edit visually, and publish in seconds.
            </p>

            <div>
              <Link
                href="/dashboard"
                className="mavly-btn-primary text-xs font-semibold"
                aria-label="Launch Mavly Builder"
              >
                <span>Launch Builder</span>
                <ArrowRight className="arr h-3.5 w-3.5" aria-hidden="true" />
              </Link>
            </div>
          </div>

          {/* Link Columns */}
          <div className="grid grid-cols-2 gap-8 text-sm sm:grid-cols-4 lg:col-span-8">
            <div className="flex flex-col gap-3.5">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-[var(--ink)]">
                Product
              </span>
              <nav className="flex flex-col gap-2.5 text-[13px]">
                <Link
                  href="/features"
                  className="inline-flex items-center gap-1 text-[var(--ink-3)] transition-colors hover:text-[var(--accent)]"
                >
                  <span>Features</span>
                </Link>
                <Link
                  href="/templates"
                  className="inline-flex items-center gap-1 text-[var(--ink-3)] transition-colors hover:text-[var(--accent)]"
                >
                  <span>Templates</span>
                </Link>
                <Link
                  href="/pricing"
                  className="inline-flex items-center gap-1 text-[var(--ink-3)] transition-colors hover:text-[var(--accent)]"
                >
                  <span>Pricing</span>
                </Link>
                <Link
                  href="/integrations"
                  className="inline-flex items-center gap-1 text-[var(--ink-3)] transition-colors hover:text-[var(--accent)]"
                >
                  <span>Integrations</span>
                </Link>
                <Link
                  href="/changelog"
                  className="inline-flex items-center gap-1 text-[var(--ink-3)] transition-colors hover:text-[var(--accent)]"
                >
                  <span>Changelog</span>
                </Link>
              </nav>
            </div>

            <div className="flex flex-col gap-3.5">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-[var(--ink)]">
                Resources
              </span>
              <nav className="flex flex-col gap-2.5 text-[13px]">
                <Link
                  href="/docs"
                  className="text-[var(--ink-3)] transition-colors hover:text-[var(--accent)]"
                >
                  Documentation
                </Link>
                <Link
                  href="/tutorials"
                  className="text-[var(--ink-3)] transition-colors hover:text-[var(--accent)]"
                >
                  Tutorials
                </Link>
                <Link
                  href="/blog"
                  className="text-[var(--ink-3)] transition-colors hover:text-[var(--accent)]"
                >
                  Blog
                </Link>
                <Link
                  href="/faq"
                  className="text-[var(--ink-3)] transition-colors hover:text-[var(--accent)]"
                >
                  FAQs
                </Link>
              </nav>
            </div>

            <div className="flex flex-col gap-3.5">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-[var(--ink)]">
                Company
              </span>
              <nav className="flex flex-col gap-2.5 text-[13px]">
                <Link
                  href="/about"
                  className="text-[var(--ink-3)] transition-colors hover:text-[var(--accent)]"
                >
                  About Mavly
                </Link>
                <Link
                  href="/contact"
                  className="text-[var(--ink-3)] transition-colors hover:text-[var(--accent)]"
                >
                  Contact
                </Link>
                <Link
                  href="/careers"
                  className="text-[var(--ink-3)] transition-colors hover:text-[var(--accent)]"
                >
                  Careers
                </Link>
              </nav>
            </div>

            <div className="flex flex-col gap-3.5">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-[var(--ink)]">
                Support &amp; Legal
              </span>
              <nav className="flex flex-col gap-2.5 text-[13px]">
                <Link
                  href="/support"
                  className="inline-flex items-center gap-1 font-medium text-[var(--ink-3)] transition-colors hover:text-[var(--accent)]"
                >
                  <span>Help &amp; Support</span>
                  <ArrowUpRight className="h-3.5 w-3.5 opacity-60" aria-hidden="true" />
                </Link>
                <Link
                  href="/terms"
                  className="text-[var(--ink-3)] transition-colors hover:text-[var(--accent)]"
                >
                  Terms of Service
                </Link>
                <Link
                  href="/privacy"
                  className="text-[var(--ink-3)] transition-colors hover:text-[var(--accent)]"
                >
                  Privacy Policy
                </Link>
              </nav>
            </div>
          </div>
        </div>

        {/* 3. Divider, Copyright & Bottom Controls */}
        <div className="flex flex-col items-center justify-between gap-4 pt-8 text-xs text-[var(--ink-3)] sm:flex-row">
          <div>© {new Date().getFullYear()} Mavly. All rights reserved.</div>
          <button
            type="button"
            onClick={scrollToTop}
            className="mavly-btn-secondary h-10 px-4 text-xs font-medium"
            aria-label="Back to top"
          >
            <span>Back to top</span>
            <ArrowUp className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      </div>
    </footer>
  );
}
