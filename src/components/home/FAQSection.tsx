"use client";

import React, { useState } from "react";
import { Plus, Minus } from "lucide-react";
import {
  PRICING_PLANS,
  YEARLY_DISCOUNT_PERCENT,
  formatINR,
} from "@/lib/pricing-config";

interface FAQItem {
  q: string;
  a: React.ReactNode;
}

export function FAQSection() {
  const [openIndex, setOpenIndex] = useState<number | null>(0);

  const toggleItem = (idx: number) => {
    setOpenIndex((prev) => (prev === idx ? null : idx));
  };

  const faqs: FAQItem[] = [
    {
      q: "What is Mavly?",
      a: "Mavly is an AI website builder that turns your ideas into beautiful, functional websites. Describe what you want to create, and Mavly helps generate the website layout, styles, components, and pages for you to refine.",
    },
    {
      q: "Do I need any coding knowledge to use Mavly?",
      a: "No coding knowledge is required to get started. Describe the website you want to create in plain language, then use the available editing tools to refine the result.",
    },
    {
      q: "How does the visual in-browser editor work?",
      a: "Mavly's visual editor lets you work with your generated website directly in the browser. You can click on elements like headlines, text, buttons, and images in the live preview to customize content, tweak styles, and see your changes instantly.",
    },
    {
      q: "Can I connect my own custom domain?",
      a: "Yes. Mavly supports connecting custom domains with automated SSL provisioning. You can connect an existing domain from any registrar with standard DNS records or manage web addresses directly from the project settings.",
    },
    {
      q: "What kind of websites can I build with Mavly?",
      a: "Mavly can help you create websites based on your ideas and requirements, including landing pages, portfolios, business websites, restaurant showcases, blogs, and full-stack web applications with interactive databases and forms.",
    },
    {
      q: "How does Mavly pricing work?",
      a: (
        <span>
          Mavly offers three plans:{" "}
          {PRICING_PLANS.map((plan, index) => (
            <React.Fragment key={plan.id}>
              {index > 0 ? (index === PRICING_PLANS.length - 1 ? " and " : ", ") : ""}
              {plan.name} ({formatINR(plan.monthlyPrice)}/month, {plan.creditsPerMonth} credits)
            </React.Fragment>
          ))}
          . Yearly billing includes {YEARLY_DISCOUNT_PERCENT}% off. View our{" "}
          <a
            href="#pricing"
            onClick={(e) => e.stopPropagation()}
            className="font-semibold text-[var(--brand-blue)] underline underline-offset-2 hover:text-[var(--brand-blue-hover)]"
          >
            Pricing section
          </a>{" "}
          for plan details and calculations.
        </span>
      ),
    },
  ];

  return (
    <section id="faqs" className="relative bg-[#F3F3F3] py-20 sm:py-24 md:py-28">
      <div className="mx-auto max-w-4xl px-4 sm:px-6">
        <div className="mx-auto mb-14 max-w-2xl text-center">
          <span className="inline-flex items-center rounded-full bg-white px-3.5 py-1 text-xs font-semibold tracking-wide text-foreground shadow-xs">
            Frequently Asked Questions
          </span>
          <h2 className="mt-4 text-3xl font-bold leading-tight tracking-tight text-foreground sm:text-4xl md:text-5xl">
            Got questions? We&apos;ve got answers.
          </h2>
          <p className="mt-4 text-sm leading-relaxed text-muted-foreground sm:text-base">
            Everything you need to know about building websites with Mavly.
          </p>
        </div>

        <div className="space-y-3">
          {faqs.map((faq, idx) => {
            const isOpen = openIndex === idx;
            const btnId = `faq-trigger-${idx}`;
            const panelId = `faq-panel-${idx}`;

            return (
              <div
                key={idx}
                className={`overflow-hidden rounded-2xl border bg-white transition-colors duration-150 ${
                  isOpen
                    ? "border-[var(--brand-blue)]/40 shadow-sm"
                    : "border-border hover:border-[var(--border-strong)]"
                }`}
              >
                <h3>
                  <button
                    type="button"
                    id={btnId}
                    aria-expanded={isOpen}
                    aria-controls={panelId}
                    onClick={() => toggleItem(idx)}
                    className="flex w-full cursor-pointer select-none items-center justify-between gap-4 px-6 py-5 text-left text-sm font-semibold text-foreground transition-colors hover:bg-[#F3F3F3]/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary sm:text-base"
                  >
                    <span className="pr-2">{faq.q}</span>
                    <span
                      aria-hidden="true"
                      className={`grid size-8 shrink-0 place-items-center rounded-full border transition-colors duration-150 ${
                        isOpen
                          ? "border-[var(--brand-blue)] bg-[var(--brand-pale-blue)] text-[var(--brand-blue)]"
                          : "border-border bg-[#F3F3F3] text-muted-foreground"
                      }`}
                    >
                      {isOpen ? (
                        <Minus className="h-4 w-4" aria-hidden="true" />
                      ) : (
                        <Plus className="h-4 w-4" aria-hidden="true" />
                      )}
                    </span>
                  </button>
                </h3>

                <div
                  id={panelId}
                  role="region"
                  aria-labelledby={btnId}
                  data-open={isOpen ? "true" : "false"}
                  data-state={isOpen ? "open" : "closed"}
                  className="mavly-accordion-content"
                >
                  <div className="mavly-accordion-inner">
                    <div className="border-t border-border px-6 pb-6 pt-4 text-xs leading-relaxed text-muted-foreground sm:text-sm">
                      {faq.a}
                    </div>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </section>
  );
}
