import Link from "next/link";
import { ArrowRight } from "lucide-react";

/**
 * Promotional video section for the public marketing page.
 *
 * A server component on purpose: the YouTube player is a native, lazy
 * iframe, so this section ships no client JavaScript. YouTube's own poster
 * and play button provide click-to-play; nothing autoplays with sound.
 */
const VIDEO_ID = "aJB9iO2xn_w";
const VIDEO_TITLE = "Build Any Website with AI in Minutes | Meet Mavly 🚀";
const EMBED_URL = `https://www.youtube-nocookie.com/embed/${VIDEO_ID}?rel=0&modestbranding=1`;
const WATCH_URL = `https://youtu.be/${VIDEO_ID}`;

export function PromotionalVideoSection() {
  return (
    <section
      id="discover-mavly"
      className="relative py-24 sm:py-32 bg-[var(--clay-base)] overflow-hidden"
    >
      {/* Ambient brand glow — peach-pink and royal blue, kept subtle. */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute left-1/2 top-1/3 -z-0 h-[520px] w-[min(1100px,130vw)] -translate-x-1/2 -translate-y-1/2 rounded-full opacity-70 blur-3xl"
        style={{
          background:
            "radial-gradient(closest-side, rgba(255,216,216,0.55), rgba(9,63,180,0.09) 55%, transparent 100%)",
        }}
      />

      <div className="relative z-10 mx-auto max-w-6xl px-4 sm:px-6">
        {/* Section header */}
        <div className="mx-auto mb-12 max-w-3xl text-center sm:mb-16">
          <span className="mb-3 block text-xs font-bold uppercase tracking-widest text-muted-foreground">
            Discover Mavly
          </span>
          <h2 className="text-3xl font-black leading-tight tracking-tight text-foreground sm:text-4xl md:text-5xl">
            Your Ideas Deserve to Come to Life.
          </h2>
          <p className="mx-auto mt-4 max-w-2xl text-sm font-normal leading-relaxed text-muted-foreground sm:text-base">
            See how Mavly transforms your ideas into beautiful, functional
            websites — without writing a single line of code.
          </p>
        </div>

        {/* Cinematic video frame */}
        <div className="relative rounded-3xl border border-[var(--clay-line)] bg-[var(--clay-surface)] p-2 shadow-[var(--clay-float)] sm:rounded-[2rem] sm:p-3">
          <div className="relative aspect-video w-full overflow-hidden rounded-2xl bg-black sm:rounded-[1.35rem]">
            <iframe
              src={EMBED_URL}
              title={VIDEO_TITLE}
              loading="lazy"
              allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
              allowFullScreen
              referrerPolicy="strict-origin-when-cross-origin"
              className="absolute inset-0 h-full w-full border-0"
            />
          </div>
        </div>

        {/* Subtle CTA under the video */}
        <div className="mx-auto mt-10 flex max-w-xl flex-col items-center text-center sm:mt-12">
          <p className="text-sm font-medium leading-relaxed text-foreground sm:text-base">
            Have an idea? Start building with Mavly.
          </p>
          <Link
            href="/dashboard"
            className="mavly-btn-primary mt-5 px-6 py-3 text-xs font-semibold sm:text-sm"
          >
            <span>Start Building</span>
            <ArrowRight className="h-4 w-4 shrink-0" aria-hidden="true" />
          </Link>
          <a
            href={WATCH_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="mt-4 text-[11px] font-medium text-muted-foreground underline-offset-4 transition-colors hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-black focus-visible:ring-offset-2"
          >
            Watch on YouTube
          </a>
        </div>
      </div>
    </section>
  );
}
