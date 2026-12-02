"use client";

import { useState, useEffect, useRef, useCallback } from "react";
import Link from "next/link";
import Image from "next/image";
import { usePathname } from "next/navigation";
import { ArrowRight, Menu, ChevronDown } from "lucide-react";
import { AnnouncementBanner } from "@/components/common/AnnouncementBanner";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
  SheetClose,
} from "@/components/ui/sheet";

type MenuItem = {
  label: string;
  description?: string;
  href: string;
};

type NavMenu = {
  label: string;
  items: MenuItem[];
};

const MENUS: NavMenu[] = [
  {
    label: "Product",
    items: [
      { label: "Features", description: "AI builder, visual editor & database", href: "/features" },
      { label: "Templates", description: "Curated starter layouts", href: "/templates" },
      { label: "Integrations", description: "GitHub, Figma & Razorpay", href: "/integrations" },
      { label: "Changelog", description: "Latest platform updates", href: "/changelog" },
    ],
  },
  {
    label: "Resources",
    items: [
      { label: "Documentation", description: "Guides and platform reference", href: "/docs" },
      { label: "Tutorials", description: "Step-by-step walkthroughs", href: "/tutorials" },
      { label: "FAQ", description: "Answers to common questions", href: "/faq" },
      { label: "Help & Support", description: "Reach the Mavly team", href: "/support" },
    ],
  },
];

const PRICING_ANCHOR = "pricing";

export function HomeNavigation({ variant }: { variant?: "hero" | "solid" }) {
  const pathname = usePathname();
  const isHeroRoute = variant ? variant === "hero" : pathname === "/";
  const [heroBackdropVisible, setHeroBackdropVisible] = useState(true);
  const [menuOpen, setMenuOpen] = useState(false);
  const [openMenu, setOpenMenu] = useState<string | null>(null);
  const navRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const updateForeground = () => {
      const hero = document.querySelector<HTMLElement>("[data-home-hero]");
      const header = navRef.current?.parentElement;
      setHeroBackdropVisible(
        Boolean(
          isHeroRoute &&
            hero &&
            header &&
            hero.getBoundingClientRect().bottom > header.getBoundingClientRect().bottom,
        ),
      );
    };
    updateForeground();
    window.addEventListener("scroll", updateForeground, { passive: true });
    window.addEventListener("resize", updateForeground);
    return () => {
      window.removeEventListener("scroll", updateForeground);
      window.removeEventListener("resize", updateForeground);
    };
  }, [isHeroRoute]);

  useEffect(() => {
    setMenuOpen(false);
    setOpenMenu(null);
  }, [pathname]);

  useEffect(() => {
    if (!openMenu) return;

    const onPointerDown = (event: MouseEvent | TouchEvent) => {
      if (!navRef.current?.contains(event.target as Node)) setOpenMenu(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpenMenu(null);
    };

    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("touchstart", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("touchstart", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [openMenu]);

  const scrollToPricing = useCallback(
    (event: React.MouseEvent<HTMLAnchorElement>) => {
      setOpenMenu(null);
      setMenuOpen(false);

      if (pathname !== "/") return;

      const target = document.getElementById(PRICING_ANCHOR);
      if (!target) return;

      event.preventDefault();
      const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      target.scrollIntoView({
        behavior: reduced ? "auto" : "smooth",
        block: "start",
      });
      window.history.replaceState(null, "", `#${PRICING_ANCHOR}`);
    },
    [pathname],
  );

  const heroTopMode = isHeroRoute && heroBackdropVisible;

  return (
    <header
      className={`fixed top-0 left-0 right-0 z-50 ${
        isHeroRoute
          ? "border-b border-transparent bg-transparent shadow-none backdrop-blur-none"
          : "bg-white/88 backdrop-blur-xl border-b border-black/[0.07] shadow-[0_4px_24px_-8px_rgba(0,8,18,0.08)]"
      }`}
    >
      <AnnouncementBanner />

      <div
        ref={navRef}
        className="mx-auto flex h-16 max-w-7xl items-center justify-between gap-4 px-4 sm:h-[72px] sm:px-8"
      >
        {/* Left: Mavly brand */}
        <Link href="/" className="group flex items-center gap-2.5 select-none">
          <div className="flex h-8 w-8 items-center justify-center overflow-hidden rounded-lg bg-white/95 p-0.5 shadow-xs ring-1 ring-black/[0.06]">
            <Image
              src="/applogo/applogo.png"
              alt="Mavly Logo"
              width={32}
              height={32}
              className="h-full w-full object-contain"
              priority
              referrerPolicy="no-referrer"
            />
          </div>
          <span
            className={`text-lg font-bold tracking-tight leading-none transition-colors duration-200 ${
              heroTopMode ? "text-white drop-shadow-xs" : "text-foreground"
            }`}
          >
            Mavly
          </span>
        </Link>

        {/* Centre: Navigation links */}
        <nav className="hidden items-center gap-1 md:flex" aria-label="Main navigation">
          {MENUS.map((menu) => {
            const isOpen = openMenu === menu.label;
            return (
              <div key={menu.label} className="relative">
                <button
                  type="button"
                  aria-expanded={isOpen}
                  aria-haspopup="menu"
                  onClick={() => setOpenMenu(isOpen ? null : menu.label)}
                  className={`inline-flex items-center gap-1 rounded-full px-3.5 py-2 text-sm font-medium transition-colors duration-150 ${
                    heroTopMode
                      ? isOpen
                        ? "bg-white/20 text-white"
                        : "text-white/90 hover:bg-white/15 hover:text-white"
                      : isOpen
                        ? "bg-muted text-foreground"
                        : "text-[#575757] hover:bg-muted hover:text-foreground"
                  }`}
                >
                  <span>{menu.label}</span>
                  <ChevronDown
                    className={`h-3.5 w-3.5 shrink-0 transition-transform duration-150 ${
                      isOpen ? "rotate-180" : ""
                    }`}
                    aria-hidden="true"
                  />
                </button>

                {isOpen && (
                  <div
                    role="menu"
                    aria-label={menu.label}
                    className="absolute left-0 top-[calc(100%+0.6rem)] w-64 rounded-2xl border border-black/[0.08] bg-white p-2 shadow-[0_20px_48px_-12px_rgba(0,8,18,0.14)]"
                  >
                    {menu.items.map((item) => (
                      <Link
                        key={item.label}
                        href={item.href}
                        role="menuitem"
                        onClick={() => setOpenMenu(null)}
                        className="flex flex-col gap-0.5 rounded-xl px-3 py-2.5 transition-colors duration-150 hover:bg-[var(--brand-pale-blue)]"
                      >
                        <span className="text-sm font-semibold text-foreground">{item.label}</span>
                        {item.description ? (
                          <span className="text-xs text-muted-foreground">{item.description}</span>
                        ) : null}
                      </Link>
                    ))}
                  </div>
                )}
              </div>
            );
          })}

          <a
            href={`/#${PRICING_ANCHOR}`}
            onClick={scrollToPricing}
            className={`inline-flex items-center rounded-full px-3.5 py-2 text-sm font-medium transition-colors duration-150 ${
              heroTopMode
                ? "text-white/90 hover:bg-white/15 hover:text-white"
                : "text-[#575757] hover:bg-muted hover:text-foreground"
            }`}
          >
            Pricing
          </a>
        </nav>

        {/* Right: Auth & primary CTA */}
        <div className="flex items-center gap-2.5">
          <Link
            href="/login"
            className={`hidden items-center rounded-full px-4 py-2 text-sm font-medium transition-colors duration-150 sm:inline-flex ${
              heroTopMode
                ? "text-white/95 hover:bg-white/15 hover:text-white"
                : "text-foreground hover:bg-muted"
            }`}
          >
            Log in
          </Link>

          <Link
            href="/login"
            className="mavly-btn-primary px-4 py-2 text-xs sm:px-5 sm:py-2.5 sm:text-sm"
          >
            <span>Get started</span>
            <ArrowRight className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          </Link>

          {/* Mobile Drawer */}
          <Sheet open={menuOpen} onOpenChange={setMenuOpen}>
            <SheetTrigger asChild>
              <button
                type="button"
                aria-label="Open navigation menu"
                className={`grid size-9 place-items-center rounded-full border transition-colors duration-150 md:hidden ${
                  heroTopMode
                    ? "border-white/30 bg-white/15 text-white backdrop-blur-md hover:bg-white/25"
                    : isHeroRoute
                      ? "border-black/20 bg-transparent text-foreground hover:bg-black/5"
                      : "border-border bg-white text-foreground hover:bg-muted"
                }`}
              >
                <Menu className="size-4" aria-hidden="true" />
              </button>
            </SheetTrigger>

            <SheetContent side="right" className="w-[min(21rem,86vw)] gap-0 bg-white p-0">
              <SheetHeader className="border-b border-border py-4 pl-5 pr-14">
                <SheetTitle className="text-base font-semibold tracking-tight">Menu</SheetTitle>
              </SheetHeader>

              <nav className="flex flex-col p-3" aria-label="Mobile navigation">
                {MENUS.map((menu) => (
                  <div key={menu.label} className="py-1.5">
                    <p className="px-3 py-1.5 text-[11px] font-bold uppercase tracking-wider text-muted-foreground/70">
                      {menu.label}
                    </p>
                    {menu.items.map((item) => (
                      <SheetClose asChild key={item.label}>
                        <Link
                          href={item.href}
                          className="flex items-center justify-between rounded-xl px-3 py-2.5 text-sm font-medium text-foreground transition-colors duration-150 hover:bg-muted"
                        >
                          <span>{item.label}</span>
                          <ArrowRight className="size-3.5 shrink-0 opacity-40" aria-hidden="true" />
                        </Link>
                      </SheetClose>
                    ))}
                  </div>
                ))}

                <div className="mt-2 border-t border-border pt-2">
                  <SheetClose asChild>
                    <a
                      href={`/#${PRICING_ANCHOR}`}
                      onClick={scrollToPricing}
                      className="flex items-center justify-between rounded-xl px-3 py-2.5 text-sm font-medium text-foreground transition-colors duration-150 hover:bg-muted"
                    >
                      <span>Pricing</span>
                      <ArrowRight className="size-3.5 shrink-0 opacity-40" aria-hidden="true" />
                    </a>
                  </SheetClose>
                  <SheetClose asChild>
                    <Link
                      href="/login"
                      className="flex items-center justify-between rounded-xl px-3 py-2.5 text-sm font-medium text-foreground transition-colors duration-150 hover:bg-muted"
                    >
                      <span>Log in</span>
                      <ArrowRight className="size-3.5 shrink-0 opacity-40" aria-hidden="true" />
                    </Link>
                  </SheetClose>
                </div>

                <div className="mt-4 px-2">
                  <SheetClose asChild>
                    <Link href="/login" className="mavly-btn-primary w-full py-2.5 text-sm">
                      <span>Get started</span>
                      <ArrowRight className="size-4" aria-hidden="true" />
                    </Link>
                  </SheetClose>
                </div>
              </nav>
            </SheetContent>
          </Sheet>
        </div>
      </div>
    </header>
  );
}
