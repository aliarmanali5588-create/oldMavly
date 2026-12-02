import Link from "next/link";
import { ArrowRight, Globe, Lock, ShieldCheck } from "lucide-react";

/**
 * Dark Premium Section — Custom Domains & Instant SSL Publishing.
 * Uses the Dark Navy (#000812), Deep Navy (#1E2454), Signature Blue (#3385F9),
 * and Pale Blue (#F0F7FF) palette with restrained radial blue lighting.
 * Highlights Mavly's real custom domain & SSL hosting support without fabricating
 * a domain-purchasing registrar checkout.
 */
export function DomainSection() {
  return (
    <section className="relative isolate overflow-hidden bg-[var(--brand-dark-navy)] py-24 sm:py-28 md:py-32">
      {/* Blue gradient ambient glow */}
      <div className="pointer-events-none absolute inset-0 -z-10" aria-hidden="true">
        <div className="absolute left-1/2 top-0 h-[36rem] w-[68rem] -translate-x-1/2 -translate-y-1/3 rounded-full bg-[radial-gradient(closest-side,rgba(51,133,249,0.38),rgba(30,36,84,0.22)_55%,transparent_80%)] blur-3xl" />
        <div className="absolute left-1/2 top-1/3 h-[22rem] w-[42rem] -translate-x-1/2 rounded-full bg-[radial-gradient(closest-side,rgba(51,133,249,0.24),transparent_72%)] blur-2xl" />
        <div className="absolute inset-x-0 bottom-0 h-28 bg-gradient-to-b from-transparent to-[var(--brand-dark-navy)]" />
      </div>

      <div className="mx-auto max-w-4xl px-4 text-center sm:px-6">
        <span className="inline-flex items-center gap-1.5 rounded-full border border-white/15 bg-[var(--brand-deep-navy)]/70 px-3.5 py-1 text-xs font-semibold tracking-wide text-[var(--brand-pale-blue)]">
          <Globe className="h-3.5 w-3.5 text-[var(--brand-blue)]" aria-hidden="true" />
          <span>Custom Domains &amp; SSL</span>
        </span>

        <h2 className="mt-5 text-3xl font-bold leading-tight tracking-tight text-white sm:text-4xl md:text-5xl">
          Publish on Your Own{" "}
          <span className="mavly-heading-highlight-light">Custom Domain</span>
        </h2>

        <p className="mx-auto mt-4 max-w-xl text-sm leading-relaxed text-[var(--brand-pale-blue)]/75 sm:text-base">
          Connect any domain you own in seconds. Mavly verifies DNS records and provisions
          auto-renewing SSL certificates automatically.
        </p>

        {/* Visual custom-domain status showcase */}
        <div className="mx-auto mt-10 max-w-xl rounded-2xl border border-white/15 bg-[var(--brand-deep-navy)]/45 p-3 backdrop-blur-md sm:mt-12 sm:p-4">
          <div className="flex flex-col gap-3 rounded-xl border border-white/10 bg-[#071024]/90 p-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-center gap-3 text-left">
              <div className="grid size-10 shrink-0 place-items-center rounded-xl bg-[var(--brand-blue)]/15 text-[var(--brand-blue)]">
                <Lock className="h-4 w-4" aria-hidden="true" />
              </div>
              <div className="min-w-0">
                <p className="truncate font-mono text-sm font-semibold text-white">
                  https://studio.yourbrand.com
                </p>
                <p className="text-xs text-[var(--brand-pale-blue)]/65">
                  TLS 1.3 · Automated DNS &amp; SSL verification
                </p>
              </div>
            </div>

            <span className="inline-flex shrink-0 items-center gap-1.5 self-start rounded-full border border-emerald-400/25 bg-emerald-500/15 px-3 py-1 text-xs font-semibold text-emerald-300 sm:self-center">
              <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
              <span>SSL Active</span>
            </span>
          </div>
        </div>

        <div className="mt-8 flex flex-wrap items-center justify-center gap-3">
          <Link href="/dashboard" className="mavly-btn-primary px-6 py-3 text-sm">
            <span>Connect a Domain</span>
            <ArrowRight className="h-4 w-4" aria-hidden="true" />
          </Link>
          <Link
            href="/features"
            className="inline-flex items-center gap-2 rounded-full border border-white/20 bg-white/[0.06] px-6 py-3 text-sm font-semibold text-white transition-colors hover:bg-white/12"
          >
            <span>Learn more</span>
          </Link>
        </div>
      </div>
    </section>
  );
}
