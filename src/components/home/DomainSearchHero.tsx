"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { ArrowUpRight, Search } from "lucide-react";
import { useReducedMotionSafe } from "@/components/workspace/generation/useReducedMotionSafe";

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

const ELLIPSE_ARC_GRADIENT =
  "radial-gradient(ellipse 50% 50% at 50% 50%, #FFFFFF 0%, #FFFFFF 18%, #F0F7FF 30%, #C7DFFF 42%, #8DBBFF 53%, #599DFB 63%, #3385F9 71%, #1D4A9A 79%, rgba(20, 47, 112, 0.72) 86%, rgba(12, 29, 72, 0.32) 93%, rgba(0, 8, 18, 0) 100%)";

const ELLIPSE_HALO_GRADIENT =
  "radial-gradient(ellipse 50% 50% at 50% 50%, rgba(141, 187, 255, 0.22) 0%, rgba(51, 133, 249, 0.14) 55%, rgba(20, 47, 112, 0.06) 80%, rgba(0, 8, 18, 0) 100%)";

/**
 * Full-width cinematic Domain Search hero section.
 *
 * Two independent soft elliptical gradient arcs (upper downward curve and
 * lower inverted upward curve) frame an uninterrupted #000812 central region.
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
    <section className="relative flex min-h-[820px] w-full flex-col items-center justify-center overflow-hidden bg-[#000812] px-4 py-64 sm:min-h-[980px] sm:px-6 sm:py-76 lg:min-h-[1120px] lg:py-88">
      {/* ── Upper curved elliptical atmospheric arc ───────────────────── */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 top-0 h-[340px] overflow-hidden sm:h-[410px] lg:h-[480px]"
      >
        {/* Wide atmospheric feathering halo */}
        <div
          className="absolute left-1/2 -top-[400px] h-[720px] w-[206%] -translate-x-1/2 sm:-top-[470px] sm:h-[860px] sm:w-[178%] lg:-top-[560px] lg:h-[1020px] lg:w-[162%]"
          style={{ backgroundImage: ELLIPSE_HALO_GRADIENT }}
        />

        {/* Oversized upper ellipse curving gently downward into #000812 */}
        <div
          className="absolute left-1/2 -top-[360px] h-[680px] w-[190%] -translate-x-1/2 sm:-top-[430px] sm:h-[820px] sm:w-[162%] lg:-top-[520px] lg:h-[980px] lg:w-[146%]"
          style={{ backgroundImage: ELLIPSE_ARC_GRADIENT }}
        />

        {/* Soft seamless top edge anchor into pure white */}
        <div
          className="absolute inset-x-0 top-0 h-28 sm:h-32 lg:h-36"
          style={{
            background:
              "radial-gradient(ellipse 180% 100% at 50% 0%, #FFFFFF 0%, rgba(255, 255, 255, 0.85) 28%, rgba(240, 247, 255, 0.26) 58%, rgba(240, 247, 255, 0) 100%)",
          }}
        />
      </div>

      {/* ── Lower inverted curved elliptical atmospheric arc ──────────── */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 bottom-0 h-[340px] overflow-hidden sm:h-[410px] lg:h-[480px]"
      >
        {/* Wide atmospheric feathering halo */}
        <div
          className="absolute left-1/2 -bottom-[400px] h-[720px] w-[206%] -translate-x-1/2 sm:-bottom-[470px] sm:h-[860px] sm:w-[178%] lg:-bottom-[560px] lg:h-[1020px] lg:w-[162%]"
          style={{ backgroundImage: ELLIPSE_HALO_GRADIENT }}
        />

        {/* Oversized lower ellipse curving gently upward from below into #000812 */}
        <div
          className="absolute left-1/2 -bottom-[360px] h-[680px] w-[190%] -translate-x-1/2 sm:-bottom-[430px] sm:h-[820px] sm:w-[162%] lg:-bottom-[520px] lg:h-[980px] lg:w-[146%]"
          style={{ backgroundImage: ELLIPSE_ARC_GRADIENT }}
        />

        {/* Soft seamless bottom edge anchor into pure white */}
        <div
          className="absolute inset-x-0 bottom-0 h-28 sm:h-32 lg:h-36"
          style={{
            background:
              "radial-gradient(ellipse 180% 100% at 50% 100%, #FFFFFF 0%, rgba(255, 255, 255, 0.85) 28%, rgba(240, 247, 255, 0.26) 58%, rgba(240, 247, 255, 0) 100%)",
          }}
        />
      </div>

      {/* ── Centered Domain Search content in the deep-black central region ─ */}
      <div className="relative z-10 mx-auto flex w-full max-w-3xl flex-col items-center text-center">
        <p className="mb-3 text-sm font-semibold tracking-wide text-[#3385F9] sm:text-base">
          Find the perfect domain
        </p>

        <h2 className="mb-8 text-3xl font-bold leading-[1.12] tracking-tight text-white sm:mb-10 sm:text-5xl md:text-[3.25rem]">
          Secure Your Own Domain Today
        </h2>

        {/* Non-interactive decorative domain showcase */}
        <div
          aria-hidden="true"
          className="pointer-events-none relative z-10 w-full max-w-[660px] select-none cursor-default"
        >
          {/* Restrained outer ambient glow */}
          <div
            className="absolute -inset-4 rounded-[28px] opacity-55 blur-xl"
            style={{
              backgroundImage:
                "radial-gradient(58% 120% at 24% 50%, rgba(51, 133, 249, 0.26) 0%, transparent 72%), radial-gradient(58% 120% at 76% 50%, rgba(249, 38, 111, 0.14) 0%, rgba(251, 146, 60, 0.11) 45%, transparent 74%)",
            }}
          />

          {/* Soft rotating neon perimeter glow */}
          <div className="domain-neon-border absolute -inset-[2px] rounded-[20px] opacity-45 blur-[8px]" />

          {/* Full-perimeter rotating multicolor border */}
          <div className="domain-neon-border relative rounded-[20px] p-[2px] shadow-[0_14px_40px_-12px_rgba(51,133,249,0.28)]">
            <div className="relative flex h-14 items-center gap-3 rounded-[18px] bg-white px-4 sm:h-[60px] sm:px-5">
              <Search
                className="h-5 w-5 shrink-0 text-black/45"
                strokeWidth={2.1}
              />

              <div className="flex min-w-0 flex-1 items-center overflow-hidden text-left">
                <span className="inline-flex max-w-full items-center whitespace-nowrap text-base font-medium leading-none text-black/75">
                  <span className="truncate">{displayedDomain}</span>
                  {!reducedMotion && (
                    <span className="domain-caret ml-0.5 inline-block h-[1.15em] w-[2px] shrink-0 rounded-full bg-[#3385F9]" />
                  )}
                </span>
              </div>

              <span className="grid h-9 w-9 shrink-0 place-items-center rounded-xl text-[#000812]">
                <ArrowUpRight className="h-5 w-5" strokeWidth={2.25} />
              </span>
            </div>
          </div>
        </div>

        <Link
          href="/dashboard"
          className="mt-4 cursor-pointer text-xs font-medium text-[#cbd5e1] transition-colors hover:text-white"
        >
          Already Have One? Transfer Your Domain
        </Link>
      </div>
    </section>
  );
}
