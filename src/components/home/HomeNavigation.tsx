"use client";

import { useState, useEffect, useRef, useCallback } from "react";
import Link from "next/link";
import Image from "next/image";
import { usePathname } from "next/navigation";
import { AnimatePresence, motion } from "framer-motion";
import {
  ArrowRight,
  BookOpen,
  ChevronDown,
  GraduationCap,
  HelpCircle,
  History,
  LayoutTemplate,
  LifeBuoy,
  Menu,
  Play,
  Plug,
  Sparkles,
  type LucideIcon,
} from "lucide-react";
import { AnnouncementBanner } from "@/components/common/AnnouncementBanner";
import { MavlyLogo } from "@/components/common/MavlyLogo";
import { useReducedMotionSafe } from "@/components/workspace/generation/useReducedMotionSafe";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
  SheetClose,
} from "@/components/ui/sheet";

type MenuKey = "Product" | "Resources";

type MenuItem = {
  label: string;
  description: string;
  href: string;
  icon: LucideIcon;
};

type NavMenu = {
  label: MenuKey;
  eyebrow: string;
  items: MenuItem[];
};

const MENUS: NavMenu[] = [
  {
    label: "Product",
    eyebrow: "Build & publish with AI",
    items: [
      {
        label: "Features",
        description: "AI builder, visual editor & database",
        href: "/features",
        icon: Sparkles,
      },
      {
        label: "Templates",
        description: "Curated starter layouts",
        href: "/templates",
        icon: LayoutTemplate,
      },
      {
        label: "Integrations",
        description: "GitHub, Figma & Razorpay",
        href: "/integrations",
        icon: Plug,
      },
      {
        label: "Changelog",
        description: "Latest platform updates",
        href: "/changelog",
        icon: History,
      },
    ],
  },
  {
    label: "Resources",
    eyebrow: "Learn & get support",
    items: [
      {
        label: "Documentation",
        description: "Guides and platform reference",
        href: "/docs",
        icon: BookOpen,
      },
      {
        label: "Tutorials",
        description: "Step-by-step walkthroughs",
        href: "/tutorials",
        icon: GraduationCap,
      },
      {
        label: "FAQ",
        description: "Answers to common questions",
        href: "/faq",
        icon: HelpCircle,
      },
      {
        label: "Help & Support",
        description: "Reach the Mavly team",
        href: "/support",
        icon: LifeBuoy,
      },
    ],
  },
];

const PRICING_ANCHOR = "pricing";
const VIDEO_ANCHOR = "discover-mavly";

export function HomeNavigation({ variant }: { variant?: "hero" | "solid" }) {
  const pathname = usePathname();
  const reducedMotion = useReducedMotionSafe();
  const isHeroRoute = variant ? variant === "hero" : pathname === "/";
  const [heroBackdropVisible, setHeroBackdropVisible] = useState(true);
  const [menuOpen, setMenuOpen] = useState(false);
  const [openMenu, setOpenMenu] = useState<MenuKey | null>(null);
  const [mobileExpanded, setMobileExpanded] = useState<Record<MenuKey, boolean>>({
    Product: true,
    Resources: false,
  });

  const headerRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const updateForeground = () => {
      const hero = document.querySelector<HTMLElement>("[data-home-hero]");
      const header = headerRef.current;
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
      if (!headerRef.current?.contains(event.target as Node)) {
        setOpenMenu(null);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpenMenu(null);
      }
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

  const scrollToSection = useCallback(
    (anchor: string) => (event: React.MouseEvent<HTMLAnchorElement>) => {
      setOpenMenu(null);
      setMenuOpen(false);

      if (pathname !== "/") return;

      const target = document.getElementById(anchor);
      if (!target) return;

      event.preventDefault();
      const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      target.scrollIntoView({
        behavior: reduced ? "auto" : "smooth",
        block: "start",
      });
      window.history.replaceState(null, "", `#${anchor}`);
    },
    [pathname],
  );

  const heroTopMode = isHeroRoute && heroBackdropVisible && openMenu === null;
  const activeMenuData = openMenu ? MENUS.find((menu) => menu.label === openMenu) ?? null : null;

  return (
    <header
      ref={headerRef}
      className={`fixed top-0 left-0 right-0 z-50 transition-[background-color,border-color,box-shadow] duration-300 ease-[var(--ease)] ${
        heroTopMode
          ? "border-b border-transparent bg-transparent shadow-none backdrop-blur-none"
          : openMenu
            ? "border-b border-[var(--line)] bg-[var(--bg)] shadow-none backdrop-blur-2xl"
            : "border-b border-[var(--line)] bg-[var(--bg)]/84 shadow-[var(--sh-1)] backdrop-blur-xl backdrop-saturate-150"
      }`}
    >
      <AnnouncementBanner />

      <div className="relative">
        <div className="mx-auto flex h-16 max-w-7xl items-center justify-between gap-4 px-4 sm:h-[72px] sm:px-8">
          {/* Left: Transparent Mavly Wordmark directly on navbar background */}
          <Link
            href="/"
            onClick={() => setOpenMenu(null)}
            className="group flex shrink-0 items-center select-none rounded-md focus-visible:outline-2 focus-visible:outline-[var(--accent)] focus-visible:outline-offset-3"
            aria-label="Mavly Home"
          >
            <MavlyLogo size="nav" alt="Mavly Logo" priority />
          </Link>

          {/* Centre: Desktop Click-Based Navigation */}
          <nav className="hidden items-center gap-1.5 md:flex" aria-label="Main navigation">
            {MENUS.map((menu) => {
              const isOpen = openMenu === menu.label;
              return (
                <button
                  key={menu.label}
                  type="button"
                  aria-expanded={isOpen}
                  aria-haspopup="menu"
                  onClick={() => setOpenMenu(isOpen ? null : menu.label)}
                  className={`inline-flex cursor-pointer items-center gap-1.5 rounded-full px-4 py-2 text-sm font-medium tracking-[-0.01em] transition-all duration-150 focus-visible:outline-2 focus-visible:outline-[var(--accent)] focus-visible:outline-offset-3 ${
                    heroTopMode
                      ? isOpen
                        ? "bg-white/20 text-white"
                        : "text-white/95 hover:bg-white/15 hover:text-white"
                      : isOpen
                        ? "bg-[var(--peach-soft)] text-[var(--ink)]"
                        : "text-[var(--ink-2)] hover:bg-[var(--surface-2)] hover:text-[var(--ink)]"
                  }`}
                >
                  <span>{menu.label}</span>
                  <ChevronDown
                    className={`h-3.5 w-3.5 shrink-0 opacity-75 transition-transform duration-200 ${
                      isOpen ? "rotate-180 opacity-100" : ""
                    }`}
                    aria-hidden="true"
                  />
                </button>
              );
            })}

            <a
              href={`/#${PRICING_ANCHOR}`}
              onClick={scrollToSection(PRICING_ANCHOR)}
              className={`inline-flex items-center rounded-full px-4 py-2 text-sm font-medium tracking-[-0.01em] transition-all duration-150 focus-visible:outline-2 focus-visible:outline-[var(--accent)] focus-visible:outline-offset-3 ${
                heroTopMode
                  ? "text-white/95 hover:bg-white/15 hover:text-white"
                  : "text-[var(--ink-2)] hover:bg-[var(--surface-2)] hover:text-[var(--ink)]"
              }`}
            >
              Pricing
            </a>
          </nav>

          {/* Right: Auth & primary CTA */}
          <div className="flex items-center gap-2 sm:gap-2.5">
            <Link
              href="/login"
              onClick={() => setOpenMenu(null)}
              className={`hidden items-center rounded-full px-4 py-2 text-sm font-medium tracking-[-0.01em] transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-[var(--accent)] focus-visible:outline-offset-3 sm:inline-flex ${
                heroTopMode
                  ? "text-white/95 hover:bg-white/15 hover:text-white"
                  : "text-[var(--ink-2)] hover:bg-[var(--surface-2)] hover:text-[var(--ink)]"
              }`}
            >
              Log in
            </Link>

            <Link
              href="/login"
              onClick={() => setOpenMenu(null)}
              className={`group inline-flex h-10 items-center justify-center gap-1.5 rounded-full px-5 text-xs font-semibold tracking-[-0.01em] transition-all duration-200 ease-[var(--ease)] hover:-translate-y-0.5 active:scale-[0.97] focus-visible:outline-2 focus-visible:outline-[var(--accent)] focus-visible:outline-offset-3 sm:h-11 sm:px-6 sm:text-sm ${
                heroTopMode
                  ? "bg-white text-black shadow-[var(--sh-2)] hover:bg-[var(--peach)]"
                  : "bg-[var(--ink)] text-[var(--bg)] shadow-[var(--sh-1)] hover:shadow-[var(--sh-3)]"
              }`}
            >
              <span>Get started</span>
              <ArrowRight
                className="h-3.5 w-3.5 shrink-0 transition-transform duration-200 ease-[var(--ease)] group-hover:translate-x-1"
                aria-hidden="true"
              />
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
                      : "border-black/15 bg-white/90 text-black hover:bg-muted"
                  }`}
                >
                  <Menu className="size-4" aria-hidden="true" />
                </button>
              </SheetTrigger>

              <SheetContent side="right" className="w-[min(22rem,88vw)] gap-0 bg-white p-0">
                <SheetHeader className="border-b border-border py-4 pl-5 pr-14">
                  <SheetTitle className="flex items-center">
                    <MavlyLogo size="sm" alt="Mavly" />
                  </SheetTitle>
                </SheetHeader>

                <nav className="flex flex-1 flex-col overflow-y-auto p-3" aria-label="Mobile navigation">
                  {MENUS.map((menu) => {
                    const expanded = mobileExpanded[menu.label];
                    const panelId = `mobile-nav-${menu.label.toLowerCase()}`;
                    return (
                      <div key={menu.label} className="py-1">
                        <button
                          type="button"
                          aria-expanded={expanded}
                          aria-controls={panelId}
                          onClick={() =>
                            setMobileExpanded((prev) => ({
                              ...prev,
                              [menu.label]: !prev[menu.label],
                            }))
                          }
                          className="flex w-full items-center justify-between rounded-xl px-3 py-2.5 text-left text-xs font-bold uppercase tracking-wider text-black/60 transition-colors hover:bg-muted"
                        >
                          <span>{menu.label}</span>
                          <ChevronDown
                            className={`h-4 w-4 transition-transform duration-200 ${
                              expanded ? "rotate-180" : ""
                            }`}
                            aria-hidden="true"
                          />
                        </button>

                        {expanded && (
                          <div id={panelId} className="mt-1 space-y-0.5 pl-1">
                            {menu.items.map((item) => {
                              const Icon = item.icon;
                              return (
                                <SheetClose asChild key={item.label}>
                                  <Link
                                    href={item.href}
                                    className="flex items-start gap-3 rounded-2xl px-3 py-2.5 transition-colors duration-150 hover:bg-[var(--peach-soft)]"
                                  >
                                    <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-[12px] bg-[var(--peach)] text-[#000000]">
                                      <Icon className="h-4 w-4" aria-hidden={true} />
                                    </span>
                                    <span className="min-w-0 flex-1">
                                      <span className="block text-sm font-semibold text-[var(--ink)]">
                                        {item.label}
                                      </span>
                                      <span className="block text-xs text-[var(--ink-3)]">
                                        {item.description}
                                      </span>
                                    </span>
                                  </Link>
                                </SheetClose>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    );
                  })}

                  <div className="mt-2 border-t border-border pt-2">
                    <SheetClose asChild>
                      <a
                        href={`/#${PRICING_ANCHOR}`}
                        onClick={scrollToSection(PRICING_ANCHOR)}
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

                  <div className="mt-4 px-2 pb-4">
                    <SheetClose asChild>
                      <Link
                        href="/login"
                        className="inline-flex h-12 w-full items-center justify-center gap-2 rounded-full bg-[var(--ink)] px-6 text-sm font-semibold text-[var(--bg)] shadow-[var(--sh-1)] transition-all hover:-translate-y-0.5 hover:shadow-[var(--sh-3)] active:scale-[0.97]"
                      >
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

        {/* ── Full-Width Desktop Mega Menu ──────────────── */}
        <AnimatePresence>
          {activeMenuData && (
            <motion.div
              key="mega-menu-shell"
              role="menu"
              aria-label={activeMenuData.label}
              initial={reducedMotion ? { opacity: 1 } : { opacity: 0, y: -8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={reducedMotion ? { opacity: 0 } : { opacity: 0, y: -6 }}
              transition={
                reducedMotion
                  ? { duration: 0 }
                  : { duration: 0.26, ease: [0.22, 1, 0.36, 1] }
              }
              className="hidden md:block absolute inset-x-0 top-full w-full overflow-hidden rounded-b-[24px] border-b border-[var(--line)] bg-[var(--surface)]/96 shadow-[var(--sh-3)] backdrop-blur-2xl backdrop-saturate-150"
            >
              {/* Soft warm ambient corner tint */}
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-0"
                style={{
                  background:
                    "radial-gradient(48% 95% at 86% 0%, rgba(255, 216, 216, 0.28) 0%, transparent 72%)",
                }}
              />

              <div className="relative mx-auto max-w-7xl px-4 py-7 sm:px-8 lg:py-8">
                <AnimatePresence mode="wait" initial={false}>
                  <motion.div
                    key={activeMenuData.label}
                    initial={reducedMotion ? { opacity: 1 } : { opacity: 0, y: 4 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={reducedMotion ? { opacity: 0 } : { opacity: 0, y: -4 }}
                    transition={
                      reducedMotion
                        ? { duration: 0 }
                        : { duration: 0.2, ease: [0.22, 1, 0.36, 1] }
                    }
                    className="grid grid-cols-12 items-stretch gap-6 lg:gap-8"
                  >
                    {/* Left / Main Navigation Cards */}
                    <div className="col-span-7 flex flex-col justify-between lg:col-span-8">
                      <div>
                        <p className="mb-3.5 px-1 text-[11px] font-bold uppercase tracking-wider text-[#575757]">
                          {activeMenuData.eyebrow}
                        </p>

                        <div className="grid grid-cols-2 gap-3">
                          {activeMenuData.items.map((item) => {
                            const Icon = item.icon;
                            return (
                              <Link
                                key={item.label}
                                href={item.href}
                                role="menuitem"
                                onClick={() => setOpenMenu(null)}
                                className="group flex items-start gap-3.5 rounded-[24px] border border-[var(--line)] bg-[var(--surface)] p-4 shadow-[var(--sh-1)] transition-all duration-200 ease-[var(--ease)] hover:-translate-y-0.5 hover:border-[var(--line-strong)] hover:shadow-[var(--sh-2)] focus-visible:outline-2 focus-visible:outline-[var(--accent)] focus-visible:outline-offset-2"
                              >
                                <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-[16px] bg-[var(--peach)] text-[#000000] transition-colors duration-200 group-hover:bg-[var(--ink)] group-hover:text-[var(--bg)]">
                                  <Icon className="h-4.5 w-4.5" aria-hidden={true} />
                                </span>

                                <div className="min-w-0 flex-1">
                                  <div className="flex items-center justify-between gap-2">
                                    <span className="text-sm font-semibold tracking-tight text-[var(--ink)] transition-colors duration-150 group-hover:text-[var(--accent)]">
                                      {item.label}
                                    </span>
                                    <ArrowRight
                                      className="h-3.5 w-3.5 shrink-0 text-[var(--ink-3)] opacity-0 transition-all duration-200 ease-[var(--ease)] group-hover:translate-x-1 group-hover:text-[var(--accent)] group-hover:opacity-100"
                                      aria-hidden="true"
                                    />
                                  </div>
                                  <p className="mt-1 text-xs leading-relaxed text-[var(--ink-3)]">
                                    {item.description}
                                  </p>
                                </div>
                              </Link>
                            );
                          })}
                        </div>
                      </div>
                    </div>

                    {/* Right Showcase Panel */}
                    <div className="col-span-5 lg:col-span-4">
                      {activeMenuData.label === "Product" ? (
                        <a
                          href={`/#${VIDEO_ANCHOR}`}
                          onClick={scrollToSection(VIDEO_ANCHOR)}
                          className="group flex h-full flex-col justify-between rounded-[24px] border border-[var(--line)] bg-[var(--surface)] p-4 shadow-[var(--sh-1)] transition-all duration-200 ease-[var(--ease)] hover:-translate-y-0.5 hover:border-[var(--line-strong)] hover:shadow-[var(--sh-2)] focus-visible:outline-2 focus-visible:outline-[var(--accent)] focus-visible:outline-offset-2"
                        >
                          <div className="relative aspect-[16/9] w-full overflow-hidden rounded-[16px] bg-black">
                            <Image
                              src="/homebanner.avif"
                              alt="See Mavly in Action"
                              fill
                              sizes="360px"
                              className="object-cover object-center transition-transform duration-300 group-hover:scale-[1.03]"
                            />
                            <div className="absolute inset-0 bg-gradient-to-t from-black/55 via-black/15 to-transparent" />
                            <span className="absolute inset-0 flex items-center justify-center">
                              <span className="flex h-11 w-11 items-center justify-center rounded-full border border-white/40 bg-white/95 text-black shadow-[var(--sh-2)] transition-transform duration-200 group-hover:scale-110 group-hover:bg-[var(--accent)] group-hover:text-white">
                                <Play className="ml-0.5 h-4 w-4 fill-current" aria-hidden="true" />
                              </span>
                            </span>
                          </div>

                          <div className="mt-3 flex items-center justify-between gap-2 px-1">
                            <div>
                              <p className="text-sm font-semibold tracking-tight text-[var(--ink)]">
                                See Mavly in Action
                              </p>
                              <p className="mt-0.5 text-xs text-[var(--ink-3)]">
                                Watch plain-language prompts turn into live sites.
                              </p>
                            </div>
                            <ArrowRight
                              className="h-4 w-4 shrink-0 text-[var(--accent)] transition-transform duration-200 ease-[var(--ease)] group-hover:translate-x-1"
                              aria-hidden="true"
                            />
                          </div>
                        </a>
                      ) : (
                        <div className="flex h-full flex-col justify-between rounded-[24px] border border-[var(--line)] bg-[var(--peach-soft)] p-6">
                          <div>
                            <span className="badge">
                              <LifeBuoy className="h-3.5 w-3.5 text-[var(--ink)]" aria-hidden="true" />
                              <span>Mavly Support</span>
                            </span>
                            <h3 className="mt-3 text-base font-bold tracking-tight text-[var(--ink)]">
                              Everything you need to launch with confidence
                            </h3>
                            <p className="mt-1.5 text-xs leading-relaxed text-[var(--ink-2)]">
                              Explore step-by-step platform guides, answers to common billing and
                              domain questions, or reach our engineering support team directly.
                            </p>
                          </div>

                          <div className="mt-5 flex flex-wrap items-center gap-2.5">
                            <Link
                              href="/docs"
                              onClick={() => setOpenMenu(null)}
                              className="inline-flex h-10 items-center gap-1.5 rounded-full bg-[var(--ink)] px-5 text-xs font-semibold text-[var(--bg)] transition-all hover:-translate-y-0.5 hover:shadow-[var(--sh-2)]"
                            >
                              <span>Browse Docs</span>
                              <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                            </Link>
                            <Link
                              href="/support"
                              onClick={() => setOpenMenu(null)}
                              className="inline-flex h-10 items-center gap-1.5 rounded-full border border-[var(--line-strong)] bg-[var(--surface)] px-5 text-xs font-semibold text-[var(--ink)] transition-colors hover:border-[var(--ink)]"
                            >
                              <span>Contact Support</span>
                            </Link>
                          </div>
                        </div>
                      )}
                    </div>
                  </motion.div>
                </AnimatePresence>
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </header>
  );
}
