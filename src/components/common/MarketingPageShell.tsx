"use client";

import React from "react";
import { ScrollProgressIndicator } from "@/components/common/ScrollProgressIndicator";
import { HomeNavigation } from "@/components/home/HomeNavigation";
import { HomeFooter } from "@/components/home/HomeFooter";

interface MarketingPageShellProps {
  children: React.ReactNode;
}

export function MarketingPageShell({ children }: MarketingPageShellProps) {
  return (
    <div className="flex min-h-screen flex-col justify-between bg-white font-sans text-foreground mavly-page-enter">
      <ScrollProgressIndicator />
      <HomeNavigation variant="solid" />
      <main className="w-full flex-1 pt-24 pb-20 sm:pt-28">{children}</main>
      <HomeFooter />
    </div>
  );
}
