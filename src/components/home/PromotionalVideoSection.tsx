/**
 * Promotional video section — Mavly product demonstration.
 * Preserves the real Mavly YouTube video embed (`aJB9iO2xn_w`) without autoplay.
 */
const VIDEO_ID = "aJB9iO2xn_w";
const VIDEO_TITLE = "Build Any Website with AI in Minutes | Meet Mavly";
const EMBED_URL = `https://www.youtube-nocookie.com/embed/${VIDEO_ID}?rel=0&modestbranding=1`;

export function PromotionalVideoSection() {
  return (
    <section
      id="discover-mavly"
      className="relative overflow-hidden bg-white py-20 sm:py-24 md:py-28"
    >
      <div
        aria-hidden="true"
        className="pointer-events-none absolute left-1/2 top-1/2 -z-0 h-[480px] w-[min(1000px,120vw)] -translate-x-1/2 -translate-y-1/2 rounded-full opacity-70 blur-3xl"
        style={{
          background:
            "radial-gradient(closest-side, rgba(51, 133, 249, 0.12), rgba(249, 38, 111, 0.06) 55%, transparent 100%)",
        }}
      />

      <div className="relative z-10 mx-auto max-w-6xl px-4 sm:px-6 lg:px-8">
        <div className="mx-auto mb-12 max-w-3xl text-center sm:mb-16">
          <span className="inline-flex items-center rounded-full bg-[var(--brand-pale-blue)] px-3.5 py-1 text-xs font-semibold tracking-wide text-[var(--brand-blue)]">
            Build in minutes
          </span>
          <h2 className="mt-4 text-3xl font-bold leading-tight tracking-tight text-foreground sm:text-4xl md:text-5xl">
            See Mavly in Action
          </h2>
          <p className="mx-auto mt-4 max-w-2xl text-sm leading-relaxed text-muted-foreground sm:text-base">
            Watch how Mavly transforms plain-language prompts into responsive, production-ready
            websites without writing boilerplate code.
          </p>
        </div>

        <div className="rounded-[28px] border border-border bg-[#F3F3F3] p-2.5 shadow-md sm:p-4">
          <div className="relative aspect-video w-full overflow-hidden rounded-2xl bg-[var(--brand-dark-navy)] sm:rounded-[20px]">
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
      </div>
    </section>
  );
}
