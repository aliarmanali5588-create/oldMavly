"use client";

import { useEffect } from "react";
import { usePathname } from "next/navigation";

/**
 * Activates Mavly Design System v1 `.reveal` scroll-reveal animations across
 * initial SSR renders, client route transitions, and dynamically mounted trees.
 */
export function ScrollRevealObserver() {
  const pathname = usePathname();

  useEffect(() => {
    if (typeof window === "undefined" || typeof document === "undefined") {
      return;
    }

    const prefersReducedMotion =
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    const revealImmediately = (el: Element) => {
      el.classList.add("in");
    };

    const scanAndObserve = (observer: IntersectionObserver | null) => {
      const targets = document.querySelectorAll(".reveal:not(.in)");
      const viewportThreshold = window.innerHeight * 0.96;

      targets.forEach((el) => {
        if (prefersReducedMotion || !observer) {
          revealImmediately(el);
          return;
        }
        const rect = el.getBoundingClientRect();
        if (rect.top <= viewportThreshold && rect.bottom >= 0) {
          revealImmediately(el);
        } else {
          observer.observe(el);
        }
      });
    };

    let io: IntersectionObserver | null = null;

    if (!prefersReducedMotion && "IntersectionObserver" in window) {
      io = new IntersectionObserver(
        (entries) => {
          entries.forEach((entry) => {
            if (entry.isIntersecting) {
              entry.target.classList.add("in");
              io?.unobserve(entry.target);
            }
          });
        },
        { threshold: 0.08, rootMargin: "0px 0px -32px 0px" }
      );
    }

    scanAndObserve(io);

    let rafId = 0;
    const mo = new MutationObserver(() => {
      if (rafId) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => scanAndObserve(io));
    });

    mo.observe(document.body, { childList: true, subtree: true });

    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      mo.disconnect();
      io?.disconnect();
    };
  }, [pathname]);

  return null;
}
