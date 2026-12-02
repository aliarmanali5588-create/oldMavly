import type { Metadata } from "next";

import { DomainSearchHero } from "@/components/home/DomainSearchHero";

export const metadata: Metadata = {
  title: "Find Your Domain — Mavly",
  description:
    "Search for the perfect domain name and secure your own custom domain for your Mavly website.",
  alternates: {
    canonical: "https://mavly.xyz/domains",
  },
};

export default function DomainsPage() {
  return (
    <main className="bg-[#030712]">
      <DomainSearchHero />
    </main>
  );
}
