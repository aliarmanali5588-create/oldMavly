"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { ArrowUpRight, Search } from "lucide-react";

const PLACEHOLDER_SUGGESTIONS = [
  "creativestudio.dev",
  "myaistartup.com",
  "coffeeshop.cafe",
];

/**
 * Full-width dark-to-light domain showcase section.
 *
 * Uses Mavly's official palette (#000000, #000812, #1E2454, #3385F9, #F0F7FF,
 * #FFFFFF) to frame the domain input visual above a smooth luminous bottom
 * gradient transition. Presentation only — no domain API or registrar lookup.
 */
export function DomainSearchHero() {
  const [index, setIndex] = useState(0);
  const [paused, setPaused] = useState(false);
  const [value, setValue] = useState("");
  const [focused, setFocused] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (paused) return;

    const timer = window.setInterval(() => {
      setIndex((current) => (current + 1) % PLACEHOLDER_SUGGESTIONS.length);
    }, 2800);

    return () => window.clearInterval(timer);
  }, [paused]);

  return (
    <section className="w-full bg-white">
      <div
        className="relative flex min-h-[680px] w-full flex-col items-center justify-center overflow-hidden rounded-[44px] bg-[#000812] px-6 pt-28 pb-36 shadow-[0_22px_54px_-24px_rgba(51,133,249,0.24)] sm:min-h-[760px] sm:rounded-[64px] sm:pt-32 sm:pb-44 lg:rounded-[84px]"
        style={{
          backgroundImage:
            "linear-gradient(180deg, #000000 0%, #000812 36%, #0B1636 58%, #1E2454 73%, #3385F9 88%, #D8E9FF 96%, #F0F7FF 100%)",
        }}
      >
        {/* Subtle upper deep-navy ambient lighting */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 bg-[radial-gradient(72%_52%_at_50%_38%,rgba(30,36,84,0.42)_0%,rgba(51,133,249,0.1)_48%,transparent_78%)]"
        />

        {/* Large soft signature blue glow near the bottom (clipped to curved boundary) */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute -bottom-20 left-1/2 h-[400px] w-[min(1440px,150vw)] -translate-x-1/2 rounded-[100%] blur-[64px]"
          style={{
            background:
              "radial-gradient(closest-side, rgba(240, 247, 255, 0.92) 0%, rgba(51, 133, 249, 0.64) 48%, rgba(30, 36, 84, 0.28) 76%, transparent 100%)",
          }}
        />

        {/* Smooth blue-to-pale-blue bottom transition inside the curved edge */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 bottom-0 h-40 sm:h-48"
          style={{
            background:
              "linear-gradient(180deg, transparent 0%, rgba(51, 133, 249, 0.22) 38%, rgba(216, 233, 255, 0.72) 76%, #F0F7FF 100%)",
          }}
        />

        {/* ── Centered content over dark/deep-navy core ─────────────────── */}
        <div className="relative z-10 mx-auto flex w-full max-w-3xl flex-col items-center text-center">
          <p className="mb-3 text-sm font-semibold tracking-wide text-[#3385F9] sm:text-base">
            Find the perfect domain
          </p>

          <h2 className="mb-9 text-4xl font-bold leading-[1.1] tracking-tight text-white sm:text-5xl md:text-[3.25rem]">
            Secure Your Own Domain Today
          </h2>

          <div className="relative z-10 w-full max-w-[660px]">
            {/* Soft blue glow behind input (intensifies smoothly on focus) */}
            <div
              aria-hidden="true"
              className={`pointer-events-none absolute -inset-3 rounded-3xl bg-[radial-gradient(70%_115%_at_50%_50%,rgba(51,133,249,0.34)_0%,rgba(30,36,84,0.18)_52%,transparent_80%)] blur-xl transition-opacity duration-300 ${
                focused ? "opacity-100" : "opacity-65"
              }`}
            />

            <div
              role="search"
              className={`relative flex h-14 items-center gap-3 rounded-2xl border bg-white px-5 transition-[border-color,box-shadow] duration-200 sm:h-[60px] ${
                focused
                  ? "border-[#3385F9]/45 shadow-[0_18px_46px_-8px_rgba(51,133,249,0.45)]"
                  : "border-white/90 shadow-[0_14px_38px_-10px_rgba(51,133,249,0.3)]"
              }`}
            >
              <Search
                className="h-5 w-5 shrink-0 text-black/45"
                strokeWidth={2.1}
                aria-hidden="true"
              />

              <div className="relative min-w-0 flex-1">
                <input
                  ref={inputRef}
                  type="text"
                  name="domain"
                  aria-label="Search for a domain"
                  autoComplete="off"
                  spellCheck={false}
                  value={value}
                  onChange={(event) => {
                    setValue(event.target.value);
                    setPaused(true);
                  }}
                  onFocus={() => {
                    setFocused(true);
                    setPaused(true);
                  }}
                  onBlur={() => setFocused(false)}
                  onMouseDown={() => setPaused(true)}
                  className="h-10 w-full bg-transparent text-base font-medium text-black outline-none"
                />

                {value.length === 0 && (
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-y-0 left-0 flex items-center text-base font-medium text-black/40 transition-opacity duration-500"
                  >
                    {PLACEHOLDER_SUGGESTIONS[index]}
                  </span>
                )}
              </div>

              <button
                type="button"
                aria-label="Search domains"
                onClick={() => inputRef.current?.focus()}
                className="group grid h-9 w-9 shrink-0 cursor-pointer place-items-center rounded-xl text-[#000812] transition-colors hover:bg-[#F0F7FF] hover:text-[#3385F9] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#3385F9] focus-visible:ring-offset-2"
              >
                <ArrowUpRight
                  className="h-5 w-5 transition-transform duration-200 ease-out group-hover:-translate-y-0.5 group-hover:translate-x-0.5"
                  strokeWidth={2.25}
                  aria-hidden="true"
                />
              </button>
            </div>
          </div>

          <Link
            href="/dashboard"
            className="mt-4 cursor-pointer text-xs font-medium text-white/75 transition-colors hover:text-white"
          >
            Already Have One? Transfer Your Domain
          </Link>
        </div>
      </div>
    </section>
  );
}
