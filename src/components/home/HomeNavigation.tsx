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

/**
 * ═══ THE NAVIGATION ═══════════════════════════════════════════════════════
 *
 * Left: the Mavly mark. Centre: Product / Resources / Pricing. Right: Log in
 * and Get started.
 *
 * ⚠️ PRICING IS NOT A LINK. It has no dropdown and no route of its own — it
 * scrolls the homepage to the existing pricing section. Everything else in
 * the centre is a menu.
 *
 * ⚠️ PLACEHOLDERS ARE HONEST. Core Features, Domains, FAQ and Help Center are
 * rendered as disabled items, not as links to nowhere. A menu entry that
 * navigates to a 404 is worse than one that plainly says it is not ready.
 */

type MenuItem = {
  label: string;
  /** A real destination, or `null` for a placeholder that is not wired yet. */
  href: string | null;
};

type Menu = {
  label: string;
  items: MenuItem[];
};

const MENUS: Menu[] = [
  {
    label: "Product",
    items: [
      { label: "Templates", href: "/templates" },
      { label: "Core Features", href: null },
      { label: "Domains", href: null },
    ],
  },
  {
    label: "Resources",
    items: [
      { label: "FAQ", href: null },
      { label: "Help Center", href: null },
    ],
  },
];

/** The id of the existing pricing section on the homepage. */
const PRICING_ANCHOR = "pricing";

export function HomeNavigation() {
  const [menuOpen, setMenuOpen] = useState(false);
  const [openMenu, setOpenMenu] = useState<string | null>(null);
  const pathname = usePathname();
  const navRef = useRef<HTMLDivElement | null>(null);

  /* A route change must close everything. Without this, tapping a link inside
     a menu navigates behind an overlay that stays open. */
  useEffect(() => {
    setMenuOpen(false);
    setOpenMenu(null);
  }, [pathname]);

  /* Click outside, or Escape, closes the open dropdown. Both are attached only
     while a menu is open, so the page carries no idle listeners. */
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

  /**
   * ═══ SMOOTH SCROLL TO PRICING ═════════════════════════════════════════
   *
   * Pricing lives on the homepage. From the homepage this scrolls to it;
   * from any other page it navigates home first and lets the browser land on
   * the anchor. Reduced motion is respected — the jump is instant rather than
   * an animation the user asked not to see.
   */
  const scrollToPricing = useCallback(
    (event: React.MouseEvent<HTMLAnchorElement>) => {
      setOpenMenu(null);
      setMenuOpen(false);

      if (pathname !== "/") return; // let the browser follow href="/#pricing"

      const target = document.getElementById(PRICING_ANCHOR);
      if (!target) return;

      event.preventDefault();
      const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      target.scrollIntoView({
        behavior: reduced ? "auto" : "smooth",
        block: "start",
      });
      // Keep the URL shareable without adding a history entry per click.
      window.history.replaceState(null, "", `#${PRICING_ANCHOR}`);
    },
    [pathname],
  );

  return (
    <header className="fixed top-0 left-0 right-0 z-50 bg-white/85 backdrop-blur-md border-b border-black/[0.06]">
      <AnnouncementBanner />
      <div
        ref={navRef}
        className="max-w-7xl mx-auto px-4 sm:px-8 h-16 sm:h-20 flex items-center justify-between gap-3"
      >
        {/* ── LEFT: brand ─────────────────────────────────────────────── */}
        <Link href="/" className="flex items-center gap-2.5 group select-none">
          <div className="w-8 h-8 rounded-lg overflow-hidden flex items-center justify-center">
            <Image
              src="/applogo/applogo.png"
              alt="Mavly Logo"
              width={32}
              height={32}
              className="w-full h-full object-contain"
              priority
              referrerPolicy="no-referrer"
            />
          </div>
          <span className="font-bold tracking-tight text-foreground text-base sm:text-lg leading-none">
            Mavly
          </span>
        </Link>

        {/* ── CENTRE: Product / Resources / Pricing ───────────────────── */}
        <nav className="hidden md:flex items-center gap-1">
          {MENUS.map((menu) => {
            const isOpen = openMenu === menu.label;
            return (
              <div key={menu.label} className="relative">
                <button
                  type="button"
                  aria-expanded={isOpen}
                  aria-haspopup="menu"
                  onClick={() => setOpenMenu(isOpen ? null : menu.label)}
                  className={`inline-flex items-center gap-1 rounded-lg px-3 py-2 text-sm font-medium transition-colors duration-150 ${
                    isOpen
                      ? "text-foreground bg-black/[0.04]"
                      : "text-muted-foreground hover:text-foreground hover:bg-black/[0.03]"
                  }`}
                >
                  {menu.label}
                  <ChevronDown
                    className={`w-3.5 h-3.5 shrink-0 transition-transform duration-150 ${
                      isOpen ? "rotate-180" : ""
                    }`}
                    aria-hidden="true"
                  />
                </button>

                {isOpen && (
                  <div
                    role="menu"
                    aria-label={menu.label}
                    className="absolute left-0 top-[calc(100%+0.5rem)] min-w-[13rem] rounded-xl border border-black/[0.07] bg-white p-1.5 shadow-[0_12px_28px_-8px_rgba(0,0,0,0.14),0_4px_10px_-4px_rgba(0,0,0,0.06)]"
                  >
                    {menu.items.map((item) =>
                      item.href ? (
                        <Link
                          key={item.label}
                          href={item.href}
                          role="menuitem"
                          onClick={() => setOpenMenu(null)}
                          className="flex items-center justify-between rounded-lg px-3 py-2 text-sm font-medium text-foreground transition-colors duration-150 hover:bg-black/[0.04]"
                        >
                          {item.label}
                        </Link>
                      ) : (
                        <span
                          key={item.label}
                          role="menuitem"
                          aria-disabled="true"
                          className="flex items-center justify-between rounded-lg px-3 py-2 text-sm font-medium text-muted-foreground/70 cursor-default select-none"
                        >
                          {item.label}
                          <span className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground/50">
                            Soon
                          </span>
                        </span>
                      ),
                    )}
                  </div>
                )}
              </div>
            );
          })}

          {/* Pricing has no dropdown — it scrolls the page. */}
          <a
            href={`/#${PRICING_ANCHOR}`}
            onClick={scrollToPricing}
            className="inline-flex items-center rounded-lg px-3 py-2 text-sm font-medium text-muted-foreground transition-colors duration-150 hover:text-foreground hover:bg-black/[0.03]"
          >
            Pricing
          </a>
        </nav>

        {/* ── RIGHT: Log in / Get started ─────────────────────────────── */}
        <div className="flex items-center gap-2">
          <Link
            href="/login"
            className="hidden sm:inline-flex items-center rounded-lg px-3.5 py-2 text-sm font-medium text-muted-foreground transition-colors duration-150 hover:text-foreground hover:bg-black/[0.03]"
          >
            Log in
          </Link>
          <Link
            href="/login"
            className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3.5 py-2 text-xs font-semibold text-white transition-colors duration-150 hover:bg-[var(--clay-brand-hover)] sm:px-4 sm:py-2.5 sm:text-sm"
          >
            <span>Get started</span>
            <ArrowRight className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          </Link>

          {/* Below `md` the centre nav is hidden, so the menu is the only way
              to reach Product / Resources / Pricing on a phone. */}
          <Sheet open={menuOpen} onOpenChange={setMenuOpen}>
            <SheetTrigger asChild>
              <button
                type="button"
                aria-label="Open navigation menu"
                className="md:hidden grid size-9 place-items-center rounded-lg border border-black/[0.08] bg-white text-foreground transition-colors duration-150 hover:bg-black/[0.03]"
              >
                <Menu className="size-4" aria-hidden="true" />
              </button>
            </SheetTrigger>

            <SheetContent side="right" className="w-[min(20rem,85vw)] gap-0 bg-white p-0">
              <SheetHeader className="border-b border-black/[0.07] py-4 pl-5 pr-14">
                <SheetTitle className="text-base font-semibold">Menu</SheetTitle>
              </SheetHeader>

              <nav className="flex flex-col p-2">
                {MENUS.map((menu) => (
                  <div key={menu.label} className="py-1">
                    <p className="px-3 py-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground/60">
                      {menu.label}
                    </p>
                    {menu.items.map((item) =>
                      item.href ? (
                        <SheetClose asChild key={item.label}>
                          <Link
                            href={item.href}
                            className="flex items-center justify-between rounded-lg px-3 py-2.5 text-sm font-medium text-foreground transition-colors duration-150 hover:bg-black/[0.04]"
                          >
                            {item.label}
                            <ArrowRight className="size-3.5 shrink-0 opacity-40" aria-hidden="true" />
                          </Link>
                        </SheetClose>
                      ) : (
                        <span
                          key={item.label}
                          aria-disabled="true"
                          className="flex items-center justify-between rounded-lg px-3 py-2.5 text-sm font-medium text-muted-foreground/70"
                        >
                          {item.label}
                          <span className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground/50">
                            Soon
                          </span>
                        </span>
                      ),
                    )}
                  </div>
                ))}

                <div className="py-1 border-t border-black/[0.07] mt-1">
                  <SheetClose asChild>
                    <a
                      href={`/#${PRICING_ANCHOR}`}
                      onClick={scrollToPricing}
                      className="flex items-center justify-between rounded-lg px-3 py-2.5 text-sm font-medium text-foreground transition-colors duration-150 hover:bg-black/[0.04]"
                    >
                      Pricing
                      <ArrowRight className="size-3.5 shrink-0 opacity-40" aria-hidden="true" />
                    </a>
                  </SheetClose>
                  <SheetClose asChild>
                    <Link
                      href="/login"
                      className="flex items-center justify-between rounded-lg px-3 py-2.5 text-sm font-medium text-foreground transition-colors duration-150 hover:bg-black/[0.04]"
                    >
                      Log in
                      <ArrowRight className="size-3.5 shrink-0 opacity-40" aria-hidden="true" />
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
