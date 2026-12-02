/**
 * ═══ THE DOMAIN SECTION ═══════════════════════════════════════════════════
 *
 * A dark band with a blue glow, a centred heading, and a domain search field
 * that is purely illustrative.
 *
 * ⚠️ THE SEARCH FIELD DOES NOTHING, AND SAYS SO. There is no domain API, no
 * availability check, no purchase flow and no provider connection. The input is
 * a visual element: it is not wired to a form, it does not submit, and it
 * carries `aria-disabled` so a screen reader does not announce a working
 * control. The button beside it is a `<span>`, not a `<button>`, for the same
 * reason — a button that cannot act is worse than a picture of one.
 *
 * ⚠️ THE GLOW IS DECORATION. Every blurred layer is `aria-hidden` and
 * `pointer-events-none`, so none of it is reachable by keyboard or assistive
 * tech.
 */

export function DomainSection() {
  return (
    <section className="relative isolate overflow-hidden bg-[var(--brand-dark-navy)] py-20 sm:py-24 md:py-32">
      {/* ── BACKGROUND: the blue glow ────────────────────────────────────
          Three soft radial washes: a wide blue bloom behind the heading, a
          tighter highlight under it, and a white fade at the bottom edge so
          the band dissolves into the page instead of ending on a hard line. */}
      <div className="pointer-events-none absolute inset-0 -z-10" aria-hidden="true">
        <div className="absolute left-1/2 top-0 h-[38rem] w-[70rem] -translate-x-1/2 -translate-y-1/3 rounded-full bg-[radial-gradient(closest-side,rgba(51,133,249,0.42),rgba(51,133,249,0.12)_55%,transparent_78%)] blur-3xl" />
        <div className="absolute left-1/2 top-1/4 h-[26rem] w-[46rem] -translate-x-1/2 rounded-full bg-[radial-gradient(closest-side,rgba(51,133,249,0.3),transparent_72%)] blur-2xl" />
        <div className="absolute inset-x-0 bottom-0 h-40 bg-gradient-to-b from-transparent to-white" />
      </div>

      <div className="mx-auto max-w-3xl px-4 text-center sm:px-6">
        <p className="text-xs font-semibold uppercase tracking-widest text-[var(--brand-pale-blue)]/75">
          Find the perfect domain
        </p>
        <h2 className="mt-4 text-3xl font-bold leading-tight tracking-tight text-white sm:text-4xl md:text-5xl">
          Secure Your Own Domain Today
        </h2>

        {/* ── THE ILLUSTRATIVE SEARCH FIELD ─────────────────────────────
            A picture of a search box. Not a form, not an input that accepts
            text, not a control that can be submitted. */}
        <div className="mx-auto mt-10 w-full max-w-xl sm:mt-12">
          <div
            aria-disabled="true"
            className="flex items-center gap-2 rounded-xl border border-white/15 bg-white/[0.06] p-1.5 backdrop-blur-sm"
          >
            <div className="flex flex-1 items-center gap-2 px-3">
              <span className="text-sm text-white/40 select-none">yourbusiness</span>
              <span className="text-sm font-medium text-white/70 select-none">.com</span>
            </div>
            <span className="inline-flex shrink-0 items-center rounded-lg bg-[var(--brand-blue)] px-4 py-2 text-sm font-semibold text-white select-none">
              Search
            </span>
          </div>
          <p className="mt-3 text-xs text-white/40">
            Domain search is not available yet.
          </p>
        </div>
      </div>
    </section>
  );
}
