"use client";

import { useState, useEffect } from "react";
import Link from "next/link";
import Image from "next/image";
import { usePathname } from "next/navigation";
import { ArrowRight, Menu } from "lucide-react";
import { AnnouncementBanner } from "@/components/common/AnnouncementBanner";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
  SheetClose,
} from "@/components/ui/sheet";

const NAV_LINKS = [
  { label: "Features", href: "/features" },
  { label: "Pricing", href: "/pricing" },
  { label: "Docs", href: "/docs" },
  { label: "FAQs", href: "/faq" },
];

export function HomeNavigation() {
  const [menuOpen, setMenuOpen] = useState(false);
  const pathname = usePathname();

  /* A route change must close the sheet. Without this, tapping a link inside
     the mobile menu navigates behind an overlay that stays open. */
  useEffect(() => {
    setMenuOpen(false);
  }, [pathname]);

  const isActive = (href: string) =>
    pathname === href || (href !== "/" && pathname.startsWith(`${href}/`));

  return (
    <header
      className="fixed top-0 left-0 right-0 z-50 bg-transparent border-b border-transparent"
    >
      <AnnouncementBanner />
      <div className="max-w-7xl mx-auto px-4 sm:px-8 h-16 sm:h-20 flex items-center justify-between gap-3">
        {/* Brand Logo */}
        <Link
          href="/"
          className="flex items-center gap-2.5 group select-none rounded-lg"
        >
          <div className="w-8 h-8 rounded-xl overflow-hidden bg-card shadow-[var(--clay-elev-1)] p-0.5 border border-[var(--clay-line)] flex items-center justify-center transition-[box-shadow] duration-200 active:shadow-[var(--clay-well-1)]">
            <Image
              src="/applogo/applogo.png"
              alt="Mavly Logo"
              width={28}
              height={28}
              className="w-full h-full object-contain rounded-lg"
              priority
              referrerPolicy="no-referrer"
            />
          </div>
          <span className="font-bold tracking-tight text-foreground text-base sm:text-lg leading-none">
            Mavly
          </span>
        </Link>

        {/* Center Navigation Links (Desktop) */}
        <nav className="hidden md:flex items-center gap-8">
          {NAV_LINKS.map((link) => {
            const active = isActive(link.href);
            return (
              <Link
                key={link.href}
                href={link.href}
                aria-current={active ? "page" : undefined}
                className={`text-sm font-medium transition-colors duration-200 py-1 relative after:absolute after:bottom-0 after:left-0 after:right-0 after:h-0.5 after:bg-foreground after:transition-[transform] after:duration-200 ${
                  active
                    ? "text-foreground after:scale-x-100"
                    : "text-muted-foreground hover:text-foreground after:scale-x-0 hover:after:scale-x-100"
                }`}
              >
                {link.label}
              </Link>
            );
          })}
        </nav>

        {/* Right: CTA + mobile menu trigger */}
        <div className="flex items-center gap-2">
          <Link
            href="/dashboard"
            className="mavly-btn-primary px-3.5 py-2 sm:px-5 sm:py-2.5 text-xs font-semibold"
          >
            <span>Start Building</span>
            <ArrowRight className="w-3.5 h-3.5 shrink-0" />
          </Link>

          {/* Below `md` the desktop nav is hidden. Without this trigger the four
              primary marketing routes were unreachable on a phone. */}
          <Sheet open={menuOpen} onOpenChange={setMenuOpen}>
            <SheetTrigger asChild>
              <button
                type="button"
                aria-label="Open navigation menu"
                className="md:hidden grid size-9 place-items-center rounded-xl border border-[var(--clay-line)] bg-card text-foreground shadow-[var(--clay-elev-1)] transition-[box-shadow,background-color] duration-200 hover:bg-[var(--clay-sunken)] active:shadow-[var(--clay-well-1)]"
              >
                <Menu className="size-4" aria-hidden />
              </button>
            </SheetTrigger>

            <SheetContent
              side="right"
              className="w-[min(20rem,85vw)] gap-0 bg-card p-0"
            >
              <SheetHeader className="border-b border-[var(--clay-line)] py-4 pl-5 pr-14">
                <SheetTitle className="text-base font-semibold">
                  Menu
                </SheetTitle>
              </SheetHeader>

              <nav className="flex flex-col p-2">
                {NAV_LINKS.map((link) => {
                  const active = isActive(link.href);
                  return (
                    <SheetClose asChild key={link.href}>
                      <Link
                        href={link.href}
                        aria-current={active ? "page" : undefined}
                        className={`flex items-center justify-between rounded-xl px-3 py-3 text-sm font-medium transition-colors duration-200 ${
                          active
                            ? "bg-[var(--clay-sunken)] text-foreground"
                            : "text-muted-foreground hover:bg-[var(--clay-sunken)] hover:text-foreground"
                        }`}
                      >
                        {link.label}
                        <ArrowRight
                          className="size-3.5 shrink-0 opacity-40"
                          aria-hidden
                        />
                      </Link>
                    </SheetClose>
                  );
                })}
              </nav>
            </SheetContent>
          </Sheet>
        </div>
      </div>
    </header>
  );
}
