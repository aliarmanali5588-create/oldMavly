"use client";

import { Layout, Sliders, Database, Globe, ArrowRight, Check } from "lucide-react";
import Link from "next/link";

export function FeaturesSection() {
  const features = [
    {
      icon: Layout,
      title: "Prompt to Production",
      subtitle: "Effortless Creation",
      description:
        "Describe your dream website or upload your design ideas. Mavly drafts complete, responsive layouts with bespoke typography, curated color palettes, and polished components.",
      bullets: [
        "Responsive across mobile, tablet, and desktop",
        "Semantic typography and accessible component tokens",
        "Clean, maintainable Next.js and Tailwind code",
      ],
    },
    {
      icon: Sliders,
      title: "Visual In-Browser Editor",
      subtitle: "Instant Customization",
      description:
        "Make changes visually in real time. Click on any headline, card, button, or paragraph in the live preview to edit text, swap assets, and adjust styling without touching code.",
      bullets: [
        "Click-to-edit interface elements in real time",
        "Immediate preview synchronization",
        "Preserves your underlying layout structure",
      ],
    },
    {
      icon: Database,
      title: "Full-Stack Data Ready",
      subtitle: "Beyond Static Pages",
      description:
        "Easily handle dynamic data, user registrations, contact forms, and relational records. Mavly provisions database tables and API endpoints seamlessly behind your UI.",
      bullets: [
        "Visual table explorer and database records",
        "Zero-config serverless API routes",
        "Persistent data storage with automatic safety",
      ],
    },
    {
      icon: Globe,
      title: "One-Click Publishing & Domains",
      subtitle: "Live in Seconds",
      description:
        "Launch your website to the world instantly. Attach your own custom domain or use an instant preview URL with automatic SSL certificates and global distribution.",
      bullets: [
        "Instant production deployment",
        "Custom domain attachment with auto-renewing SSL",
        "High performance, scale-to-zero infrastructure",
      ],
    },
  ];

  return (
    <section id="features" className="bg-white py-20 sm:py-24 md:py-28">
      <div className="mx-auto max-w-6xl px-4 sm:px-6 lg:px-8">
        <div className="mx-auto mb-14 max-w-2xl text-center sm:mb-18">
          <span className="inline-flex items-center rounded-full bg-[var(--brand-pale-blue)] px-3.5 py-1 text-xs font-semibold tracking-wide text-[var(--brand-blue)]">
            Capabilities
          </span>
          <h2 className="mt-4 text-3xl font-bold tracking-tight text-foreground sm:text-4xl md:text-5xl">
            Everything you need to build stunning websites.
          </h2>
          <p className="mt-4 text-sm leading-relaxed text-muted-foreground sm:text-base">
            Whether you&apos;re launching a business, portfolio, storefront, or web application, Mavly
            gives you total creative control without writing boilerplate code.
          </p>
        </div>

        <div className="grid grid-cols-1 gap-6 md:grid-cols-2 lg:gap-8">
          {features.map((feat) => {
            const Icon = feat.icon;
            return (
              <div
                key={feat.title}
                className="flex flex-col justify-between rounded-2xl border border-border bg-white p-8 shadow-xs transition-[border-color,box-shadow] duration-200 hover:border-[var(--border-strong)] hover:shadow-md sm:p-9"
              >
                <div>
                  <div className="mb-6 flex h-12 w-12 items-center justify-center rounded-2xl bg-[var(--brand-pale-blue)] text-[var(--brand-blue)]">
                    <Icon className="h-6 w-6" aria-hidden="true" />
                  </div>
                  <span className="text-[11px] font-bold uppercase tracking-wider text-muted-foreground">
                    {feat.subtitle}
                  </span>
                  <h3 className="mt-1.5 mb-3 text-2xl font-bold tracking-tight text-foreground">
                    {feat.title}
                  </h3>
                  <p className="mb-6 text-sm leading-relaxed text-muted-foreground">
                    {feat.description}
                  </p>
                  <ul className="space-y-2.5 border-t border-border pt-5">
                    {feat.bullets.map((bullet) => (
                      <li key={bullet} className="flex items-start gap-2.5 text-xs text-foreground sm:text-[13px]">
                        <Check className="mt-0.5 h-4 w-4 shrink-0 text-[var(--brand-blue)]" aria-hidden="true" />
                        <span>{bullet}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              </div>
            );
          })}
        </div>

        {/* Bottom CTA Callout */}
        <div className="mt-14 flex flex-col items-center justify-center rounded-[28px] bg-[var(--brand-dark-navy)] p-8 text-center text-white shadow-lg sm:mt-16 sm:p-12">
          <h3 className="text-2xl font-bold tracking-tight sm:text-3xl">
            Ready to bring your ideas to life?
          </h3>
          <p className="mx-auto mt-2.5 max-w-lg text-sm text-white/75">
            Build your first website in minutes. Type a prompt, watch it come together, and publish
            with one click.
          </p>
          <Link
            href="/dashboard"
            className="mavly-btn-primary mt-7 px-6 py-3 text-sm"
          >
            <span>Start Building with Mavly</span>
            <ArrowRight className="h-4 w-4" aria-hidden="true" />
          </Link>
        </div>
      </div>
    </section>
  );
}
