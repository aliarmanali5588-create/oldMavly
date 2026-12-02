"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { ArrowUpRight, Search } from "lucide-react";

const PLACEHOLDER_SUGGESTIONS = [
  "creativestudio.dev",
  "myaistartup.com",
  "coffeeshop.cafe",
];

const PRISM_GRADIENT =
  "linear-gradient(90deg, #3b82f6 0%, #d946ef 34%, #fbbf24 66%, #22d3ee 100%)";

/**
 * Cinematic domain-search section: two thin mirrored planet-horizon arcs
 * hugging the top and bottom edges, a calm dark center, and a white search
 * pill with a tight prism rim glow and cycling placeholder suggestions.
 *
 * Presentation only — the arrow is inert until a domain-search backend exists.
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
    <section className="relative flex min-h-[760px] w-full flex-col items-center justify-center overflow-hidden bg-[#020611] px-6 py-28">
      {/* Very subtle center depth — stays dark */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 bg-[radial-gradient(70%_55%_at_50%_50%,rgba(20,39,86,0.18)_0%,rgba(6,14,33,0.08)_45%,transparent_72%)]"
      />

      {/* ── Top curved horizon (slim arc) ───────────────────────────── */}
      <div aria-hidden="true" className="pointer-events-none absolute inset-0 overflow-hidden">
        {/* Tight atmospheric halo hugging the rim */}
        <div className="absolute left-1/2 -top-[272px] h-[360px] w-[170%] -translate-x-1/2 rounded-[100%] bg-[radial-gradient(ellipse_at_50%_100%,rgba(37,99,235,0.34)_0%,rgba(29,78,216,0.16)_35%,transparent_64%)] opacity-60 blur-[26px] motion-reduce:animate-none domain-horizon-breathe" />

        {/* Crisp luminous rim */}
        <div
          className="absolute left-1/2 -top-[275px] h-[360px] w-[170%] -translate-x-1/2 rounded-[100%] bg-[linear-gradient(to_top,#c9e6f7_0%,#b6dcf2_2.5%,#95c8e8_5%,#74aede_8%,#4b8ed4_12%,#2f6fc0_16%,#215ba6_20%,#1a4a8c_24%,#153a6b_30%,#0b1f45_36%,#020611_42%,#020611_100%)] opacity-80 blur-[9px]"
          style={{
            boxShadow:
              "inset 0 -8px 20px rgba(201,230,247,0.55), 0 8px 32px rgba(37,99,235,0.3)",
          }}
        />
      </div>

      {/* ── Bottom curved horizon (mirrored slim arc) ───────────────── */}
      <div aria-hidden="true" className="pointer-events-none absolute inset-0 overflow-hidden">
        {/* Tight atmospheric halo hugging the rim */}
        <div className="absolute left-1/2 -bottom-[272px] h-[360px] w-[170%] -translate-x-1/2 rounded-[100%] bg-[radial-gradient(ellipse_at_50%_0%,rgba(37,99,235,0.34)_0%,rgba(29,78,216,0.16)_35%,transparent_64%)] opacity-60 blur-[26px] motion-reduce:animate-none domain-horizon-breathe" />

        {/* Crisp luminous rim */}
        <div
          className="absolute left-1/2 -bottom-[275px] h-[360px] w-[170%] -translate-x-1/2 rounded-[100%] bg-[linear-gradient(to_bottom,#c9e6f7_0%,#b6dcf2_2.5%,#95c8e8_5%,#74aede_8%,#4b8ed4_12%,#2f6fc0_16%,#215ba6_20%,#1a4a8c_24%,#153a6b_30%,#0b1f45_36%,#020611_42%,#020611_100%)] opacity-80 blur-[9px]"
          style={{
            boxShadow:
              "inset 0 8px 20px rgba(201,230,247,0.55), 0 -8px 32px rgba(37,99,235,0.3)",
          }}
        />
      </div>

      {/* ── Centered content on the dark core ───────────────────────── */}
      <div className="relative z-10 mx-auto flex w-full max-w-3xl flex-col items-center text-center">
        <p className="mb-2.5 text-sm font-medium tracking-wide text-[#3b82f6] md:text-base">
          Find the perfect domain
        </p>

        <h2 className="mb-8 text-4xl font-bold leading-[1.12] tracking-tight text-white md:text-5xl">
          Secure Your Own Domain Today
        </h2>

        <div className="relative z-10 w-full max-w-2xl">
          {/* Soft tight ambient halo (intensifies on focus) */}
          <div
            aria-hidden="true"
            className={`pointer-events-none absolute -inset-2 rounded-2xl bg-[radial-gradient(65%_120%_at_50%_50%,rgba(59,130,246,0.28)_0%,rgba(59,130,246,0.1)_45%,transparent_78%)] blur-lg transition-opacity duration-500 ${
              focused ? "opacity-100" : "opacity-55"
            }`}
          />

          {/* Prism glow along the top edge */}
          <div
            aria-hidden="true"
            className="pointer-events-none absolute -top-px left-4 right-4 h-[2px] rounded-full opacity-80 blur-[4px]"
            style={{ backgroundImage: PRISM_GRADIENT }}
          />

          {/* Prism glow along the bottom edge */}
          <div
            aria-hidden="true"
            className="pointer-events-none absolute -bottom-px left-4 right-4 h-[2px] rounded-full opacity-80 blur-[4px]"
            style={{ backgroundImage: PRISM_GRADIENT }}
          />

          <div
            role="search"
            className={`relative flex h-14 items-center gap-3 rounded-2xl bg-white px-5 transition-shadow duration-300 ${
              focused
                ? "shadow-[0_14px_44px_rgba(59,130,246,0.38)]"
                : "shadow-[0_10px_34px_rgba(59,130,246,0.22)]"
            }`}
          >
            <Search
              className="h-5 w-5 shrink-0 text-slate-500"
              strokeWidth={2.25}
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
                className="h-10 w-full bg-transparent text-base font-medium text-slate-900 outline-none"
              />

              {value.length === 0 && (
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-y-0 left-0 flex items-center text-base font-medium text-slate-400 transition-opacity duration-500"
                >
                  {PLACEHOLDER_SUGGESTIONS[index]}
                </span>
              )}
            </div>

            <button
              type="button"
              aria-label="Search domains"
              onClick={() => inputRef.current?.focus()}
              className="group grid h-9 w-9 shrink-0 place-items-center rounded-lg text-[#0a1122] transition-colors hover:bg-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#3b82f6] focus-visible:ring-offset-2"
            >
              <ArrowUpRight
                className="h-5 w-5 transition-transform duration-200 ease-out group-hover:-translate-y-0.5 group-hover:translate-x-0.5 group-hover:scale-110"
                strokeWidth={2.5}
                aria-hidden="true"
              />
            </button>
          </div>
        </div>

        <Link
          href="/dashboard"
          className="mt-3.5 cursor-pointer text-xs text-slate-400 transition-colors hover:text-white"
        >
          Already Have One? Transfer Your Domain
        </Link>
      </div>
    </section>
  );
}
