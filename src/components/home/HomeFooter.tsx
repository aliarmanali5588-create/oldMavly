"use client";

import Link from "next/link";
import { ArrowUp, ArrowRight, ArrowUpRight } from "lucide-react";

export function HomeFooter() {
  const scrollToTop = () => {
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  return (
    <footer className="border-t border-black/[0.08] bg-white pt-6 pb-10 text-black sm:pt-10 sm:pb-12">
      <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
        {/* 1. Oversized Official Mavly Wordmark */}
        <div className="mb-8 px-2 sm:mb-12 sm:px-4">
          <Link
            href="/"
            aria-label="Mavly Home"
            className="mx-auto block w-full max-w-[1120px] rounded-2xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#3385F9]"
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

        {/* 2. Existing Footer Link Columns & Summary */}
        <div className="grid grid-cols-1 gap-10 border-b border-black/[0.08] pb-14 lg:grid-cols-12 lg:gap-12">
          {/* Brand Summary & Primary Action */}
          <div className="max-w-sm space-y-5 lg:col-span-4">
            <p className="text-sm leading-relaxed text-[#575757]">
              Mavly is an AI website builder that turns your ideas into beautiful, functional
              websites. Describe what you want, edit visually, and publish in seconds.
            </p>

            <div>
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
              <span className="text-[11px] font-bold uppercase tracking-wider text-black">
                Product
              </span>
              <nav className="flex flex-col gap-2.5 text-[13px]">
                <Link
                  href="/features"
                  className="inline-flex items-center gap-1 text-[#575757] transition-colors hover:text-[#3385F9]"
                >
                  <span>Features</span>
                </Link>
                <Link
                  href="/templates"
                  className="inline-flex items-center gap-1 text-[#575757] transition-colors hover:text-[#3385F9]"
                >
                  <span>Templates</span>
                </Link>
                <Link
                  href="/pricing"
                  className="inline-flex items-center gap-1 text-[#575757] transition-colors hover:text-[#3385F9]"
                >
                  <span>Pricing</span>
                </Link>
                <Link
                  href="/integrations"
                  className="inline-flex items-center gap-1 text-[#575757] transition-colors hover:text-[#3385F9]"
                >
                  <span>Integrations</span>
                </Link>
                <Link
                  href="/changelog"
                  className="inline-flex items-center gap-1 text-[#575757] transition-colors hover:text-[#3385F9]"
                >
                  <span>Changelog</span>
                </Link>
              </nav>
            </div>

            <div className="flex flex-col gap-3.5">
              <span className="text-[11px] font-bold uppercase tracking-wider text-black">
                Resources
              </span>
              <nav className="flex flex-col gap-2.5 text-[13px]">
                <Link
                  href="/docs"
                  className="text-[#575757] transition-colors hover:text-[#3385F9]"
                >
                  Documentation
                </Link>
                <Link
                  href="/tutorials"
                  className="text-[#575757] transition-colors hover:text-[#3385F9]"
                >
                  Tutorials
                </Link>
                <Link
                  href="/blog"
                  className="text-[#575757] transition-colors hover:text-[#3385F9]"
                >
                  Blog
                </Link>
                <Link
                  href="/faq"
                  className="text-[#575757] transition-colors hover:text-[#3385F9]"
                >
                  FAQs
                </Link>
              </nav>
            </div>

            <div className="flex flex-col gap-3.5">
              <span className="text-[11px] font-bold uppercase tracking-wider text-black">
                Company
              </span>
              <nav className="flex flex-col gap-2.5 text-[13px]">
                <Link
                  href="/about"
                  className="text-[#575757] transition-colors hover:text-[#3385F9]"
                >
                  About Mavly
                </Link>
                <Link
                  href="/contact"
                  className="text-[#575757] transition-colors hover:text-[#3385F9]"
                >
                  Contact
                </Link>
                <Link
                  href="/careers"
                  className="text-[#575757] transition-colors hover:text-[#3385F9]"
                >
                  Careers
                </Link>
              </nav>
            </div>

            <div className="flex flex-col gap-3.5">
              <span className="text-[11px] font-bold uppercase tracking-wider text-black">
                Support &amp; Legal
              </span>
              <nav className="flex flex-col gap-2.5 text-[13px]">
                <Link
                  href="/support"
                  className="inline-flex items-center gap-1 font-medium text-[#575757] transition-colors hover:text-[#3385F9]"
                >
                  <span>Help &amp; Support</span>
                  <ArrowUpRight className="h-3.5 w-3.5 opacity-60" aria-hidden="true" />
                </Link>
                <Link
                  href="/terms"
                  className="text-[#575757] transition-colors hover:text-[#3385F9]"
                >
                  Terms of Service
                </Link>
                <Link
                  href="/privacy"
                  className="text-[#575757] transition-colors hover:text-[#3385F9]"
                >
                  Privacy Policy
                </Link>
              </nav>
            </div>
          </div>
        </div>

        {/* 3 & 4 & 5. Divider, Copyright & Bottom Controls */}
        <div className="flex flex-col items-center justify-between gap-4 pt-8 text-xs text-[#575757] sm:flex-row">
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
      </div>
    </footer>
  );
}
