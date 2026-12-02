"use client";

import React, { useState } from "react";
import {
  Mail,
  LifeBuoy,
  CreditCard,
  Briefcase,
  Copy,
  Check,
  ExternalLink,
  Clock,
} from "lucide-react";
import { toast } from "sonner";
import { MarketingPageShell } from "@/components/common/MarketingPageShell";

interface ContactChannel {
  id: string;
  title: string;
  category: string;
  email: string;
  subject: string;
  description: string;
  icon: React.ComponentType<{ className?: string }>;
}

const CHANNELS: ContactChannel[] = [
  {
    id: "general",
    title: "General Enquiries",
    category: "Product & Partnerships",
    email: "hello@mavly.xyz",
    subject: "Mavly General Enquiry",
    description:
      "For questions about Mavly, business partnerships, press inquiries, or general questions about our website builder.",
    icon: Mail,
  },
  {
    id: "support",
    title: "Technical Support",
    category: "Builder & Hosting",
    email: "support@mavly.xyz",
    subject: "Mavly Technical Support Request",
    description:
      "For assistance with website prompt generation, live preview rendering, restore points, or custom domain configuration.",
    icon: LifeBuoy,
  },
  {
    id: "billing",
    title: "Billing & Subscriptions",
    category: "Plans & Credits",
    email: "billing@mavly.xyz",
    subject: "Mavly Billing & Subscription Inquiry",
    description:
      "For questions regarding subscription plans, payment receipts, invoice copies, or credit pack purchases.",
    icon: CreditCard,
  },
  {
    id: "careers",
    title: "Careers & Talent",
    category: "Join Our Team",
    email: "careers@mavly.xyz",
    subject: "Mavly Careers Application / Inquiry",
    description:
      "For speculative applications, engineering collaborations, or design inquiries. Tell us about what you enjoy building.",
    icon: Briefcase,
  },
];

export default function ContactPage() {
  const [copiedEmail, setCopiedEmail] = useState<string | null>(null);

  const handleCopy = async (email: string) => {
    try {
      await navigator.clipboard.writeText(email);
      setCopiedEmail(email);
      toast.success(`Copied ${email} to clipboard`);
      setTimeout(() => {
        setCopiedEmail((prev) => (prev === email ? null : prev));
      }, 2000);
    } catch {
      toast.error(`Please copy ${email} manually.`);
    }
  };

  return (
    <MarketingPageShell>
      <div className="mx-auto max-w-7xl space-y-16 px-4 sm:px-6 lg:px-8">
        <div className="mx-auto max-w-3xl space-y-4 pt-4 text-center sm:pt-8">
          <div className="inline-flex items-center gap-2 rounded-full bg-[var(--brand-pale-blue)] px-3.5 py-1 text-xs font-semibold uppercase tracking-wider text-[var(--brand-blue)]">
            <Mail className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Get in touch</span>
          </div>

          <h1 className="text-4xl font-bold leading-[1.1] tracking-tight text-foreground sm:text-5xl lg:text-6xl">
            Let&apos;s get your question to the right place.
          </h1>

          <p className="mx-auto max-w-2xl text-base leading-relaxed text-muted-foreground sm:text-lg">
            Choose the right contact channel for general enquiries, technical issues, billing
            questions, or career opportunities.
          </p>
        </div>

        <div className="mx-auto grid max-w-5xl grid-cols-1 gap-6 md:grid-cols-2 lg:gap-8">
          {CHANNELS.map((ch) => {
            const Icon = ch.icon;
            const isCopied = copiedEmail === ch.email;
            const mailtoHref = `mailto:${ch.email}?subject=${encodeURIComponent(ch.subject)}`;

            return (
              <div
                key={ch.id}
                className="flex flex-col justify-between space-y-6 rounded-2xl border border-border bg-white p-7 shadow-xs transition-[border-color,box-shadow] duration-200 hover:border-[var(--border-strong)] hover:shadow-md sm:p-8"
              >
                <div>
                  <div className="mb-5 flex items-center justify-between gap-3">
                    <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-[var(--brand-pale-blue)] text-[var(--brand-blue)]">
                      <Icon className="h-5 w-5" aria-hidden="true" />
                    </div>
                    <span className="rounded-full bg-[#F3F3F3] px-3 py-1 text-[11px] font-semibold text-muted-foreground">
                      {ch.category}
                    </span>
                  </div>

                  <h2 className="mb-2 text-xl font-bold text-foreground">{ch.title}</h2>
                  <p className="text-sm leading-relaxed text-muted-foreground">{ch.description}</p>
                </div>

                <div className="space-y-3 border-t border-border pt-5">
                  <div className="flex items-center justify-between gap-2 rounded-xl border border-border bg-[#F3F3F3]/60 p-3">
                    <div className="min-w-0 flex-1 pl-1">
                      <span className="block text-[10px] font-bold uppercase tracking-wider text-muted-foreground">
                        Email Address
                      </span>
                      <a
                        href={mailtoHref}
                        data-selectable="true"
                        title={`Open email to ${ch.email}`}
                        className="block truncate font-mono text-xs font-semibold text-foreground hover:text-[var(--brand-blue)] hover:underline"
                      >
                        {ch.email}
                      </a>
                    </div>
                    <button
                      type="button"
                      onClick={() => handleCopy(ch.email)}
                      className="inline-flex min-h-9 shrink-0 items-center gap-1.5 rounded-lg border border-border bg-white px-3 py-2 text-xs font-medium text-foreground shadow-xs transition-colors hover:bg-muted"
                      aria-label={
                        isCopied
                          ? `${ch.email} copied to clipboard`
                          : `Copy ${ch.email} to clipboard`
                      }
                    >
                      {isCopied ? (
                        <>
                          <Check className="h-3.5 w-3.5 text-success" aria-hidden="true" />
                          <span className="text-[11px] font-semibold text-success">Copied</span>
                        </>
                      ) : (
                        <>
                          <Copy className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
                          <span className="text-[11px]">Copy</span>
                        </>
                      )}
                    </button>
                  </div>

                  <a
                    href={mailtoHref}
                    aria-label={`Send a message to ${ch.email}`}
                    className="mavly-btn-primary w-full py-2.5 px-4 text-xs font-semibold"
                  >
                    <span>Send Message</span>
                    <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                  </a>
                </div>
              </div>
            );
          })}
        </div>

        <div className="mx-auto max-w-2xl space-y-2 rounded-2xl border border-border bg-[#F3F3F3] p-6 text-center text-xs">
          <div className="flex items-center justify-center gap-2 font-bold text-foreground">
            <Clock className="h-4 w-4 text-[var(--brand-blue)]" aria-hidden="true" />
            <span>Response Commitments</span>
          </div>
          <p className="leading-relaxed text-muted-foreground">
            All messages are delivered straight to our core engineering and support inboxes. We
            typically respond within 1–2 business days.
          </p>
        </div>
      </div>
    </MarketingPageShell>
  );
}
