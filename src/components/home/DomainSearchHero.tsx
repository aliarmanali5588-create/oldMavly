"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { ArrowUpRight, Search } from "lucide-react";
import { useReducedMotionSafe } from "@/components/workspace/generation/useReducedMotionSafe";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";

const SAMPLE_DOMAINS = [
  "creativestudio.dev",
  "myaistartup.com",
  "coffeeshop.cafe",
  "techstartup.ai",
  "buildsomething.io",
  "nexthorizon.com",
  "pixelstudio.design",
  "launchyouridea.app",
  "brightfuture.co",
  "cloudnest.dev",
  "digitalcraft.studio",
  "innovatelabs.ai",
  "smartbusiness.io",
  "modernagency.co",
  "startupvision.com",
  "designflow.studio",
  "futurestack.dev",
  "craftyourbrand.com",
  "nexgenlabs.ai",
  "orbitcreative.co",
  "thinkpixel.design",
  "velocityapp.io",
  "growyourbrand.com",
  "studioverse.art",
  "buildwithai.dev",
] as const;

const TYPE_SPEED_MS = 70;
const DELETE_SPEED_MS = 36;
const HOLD_MS = 1650;
const PAUSE_MS = 280;

/**
 * Full-width cinematic Domain Search hero section.
 *
 * An uninterrupted pure black region (var(--ink)) framed by a top and a bottom
 * atmospheric glow. The glows are painted with `.domain-glow--top` /
 * `.domain-glow--bottom` in globals.css using the exact locked-palette
 * `in oklch` gradient, so the orange stays vivid and never muddies to brown.
 * The domain showcase is strictly decorative and non-interactive, rotating
 * through sample domains with a typewriter animation.
 */
export function DomainSearchHero() {
  const reducedMotion = useReducedMotionSafe();
  const [domainIndex, setDomainIndex] = useState(0);
  const [charCount, setCharCount] = useState<number>(SAMPLE_DOMAINS[0].length);
  const [phase, setPhase] = useState<"typing" | "holding" | "deleting" | "pausing">("holding");

  useEffect(() => {
    if (reducedMotion) return;

    const currentWord = SAMPLE_DOMAINS[domainIndex];
    let delay = TYPE_SPEED_MS;

    if (phase === "holding") {
      delay = HOLD_MS;
    } else if (phase === "deleting") {
      delay = DELETE_SPEED_MS;
    } else if (phase === "pausing") {
      delay = PAUSE_MS;
    }

    const timer = window.setTimeout(() => {
      if (phase === "typing") {
        if (charCount < currentWord.length) {
          setCharCount((c) => c + 1);
        } else {
          setPhase("holding");
        }
      } else if (phase === "holding") {
        setPhase("deleting");
      } else if (phase === "deleting") {
        if (charCount > 0) {
          setCharCount((c) => c - 1);
        } else {
          setPhase("pausing");
        }
      } else {
        setDomainIndex((i) => (i + 1) % SAMPLE_DOMAINS.length);
        setPhase("typing");
      }
    }, delay);

    return () => window.clearTimeout(timer);
  }, [reducedMotion, domainIndex, charCount, phase]);

  const displayedDomain = reducedMotion
    ? SAMPLE_DOMAINS[0]
    : SAMPLE_DOMAINS[domainIndex].slice(0, charCount);

  return (
    <section
      data-domain-search
      className="section--dark relative flex min-h-[720px] w-full flex-col items-center justify-center overflow-hidden bg-[var(--ink)] px-4 py-52 sm:min-h-[820px] sm:px-6 sm:py-60 lg:min-h-[900px] lg:py-68"
    >
      {/* ── Upper atmospheric glow (vivid orange → ink) ───────────────── */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 top-0 h-[260px] overflow-hidden sm:h-[310px] lg:h-[350px]"
      >
        <div className="domain-glow domain-glow--top absolute inset-0" />
      </div>

      {/* ── Lower atmospheric glow (vivid orange → ink) ───────────────── */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 bottom-0 h-[260px] overflow-hidden sm:h-[310px] lg:h-[350px]"
      >
        <div className="domain-glow domain-glow--bottom absolute inset-0" />
      </div>

      {/* ── Centered Domain Search content in the deep-black central region ─ */}
      <div className="reveal relative z-10 mx-auto flex w-full max-w-3xl flex-col items-center text-center">
        <p className="mb-3 text-sm font-semibold tracking-wide text-[var(--peach)] sm:text-base">
          Find the perfect domain
        </p>

        <h2 className="mb-8 text-3xl font-semibold leading-[1.08] tracking-[-0.035em] text-[var(--bg)] sm:mb-10 sm:text-5xl md:text-[3.5rem]">
          Secure Your Own <span className="hl">Domain</span> Today
        </h2>

        {/* Non-interactive decorative domain showcase (colours only) */}
        <div
          aria-hidden="true"
          className="pointer-events-none relative z-10 w-full max-w-[660px] select-none cursor-default"
        >
          {/* Clean framed search box: white field, orange border + halo */}
          <div className="domain-search relative rounded-[20px] p-[2px]">
            <div className="relative flex h-14 items-center gap-3 rounded-[18px] bg-[var(--bg)] px-4 sm:h-[60px] sm:px-5">
              <Icon
                icon={Search}
                size={20}
                className="shrink-0 text-[var(--muted)]"
              />

              <div className="flex min-w-0 flex-1 items-center overflow-hidden text-left">
                <span className="inline-flex max-w-full items-center whitespace-nowrap text-base font-medium leading-none text-[var(--ink)]">
                  <span className="truncate">{displayedDomain}</span>
                  {!reducedMotion && (
                    <span className="domain-caret ml-0.5 inline-block h-[1.15em] w-[2px] shrink-0 rounded-full bg-[var(--accent)]" />
                  )}
                </span>
              </div>

              <Button
                variant="default"
                aria-hidden="true"
                tabIndex={-1}
                className="pointer-events-none h-11 w-11 shrink-0 rounded-[14px] p-0"
              >
                <Icon icon={ArrowUpRight} size={20} className="text-[var(--bg)]" />
              </Button>
            </div>
          </div>
        </div>

        <Link
          href="/dashboard"
          className="mt-5 cursor-pointer text-xs font-medium text-[var(--on-dark-72)] transition-colors hover:text-[var(--bg)] hover:underline hover:underline-offset-4"
        >
          Already Have One? Transfer Your Domain
        </Link>
      </div>
    </section>
  );
}
