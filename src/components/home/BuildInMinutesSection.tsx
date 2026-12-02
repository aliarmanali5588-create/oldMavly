/**
 * ═══ BUILD IN MINUTES ═════════════════════════════════════════════════════
 *
 * A section heading, a main heading, and one large video frame.
 *
 * ⚠️ THERE IS NO VIDEO. No `<video>`, no embed, no external URL, no player
 * controls. The frame is a placeholder of the right dimensions and radius so
 * the real asset can drop straight into it later. A frame that pretends to be
 * a player — with a fake play button that does nothing — would be a lie about
 * what the page can do.
 */

export function BuildInMinutesSection() {
  return (
    <section className="bg-white py-16 sm:py-20 md:py-24">
      <div className="mx-auto max-w-5xl px-4 sm:px-6 lg:px-8">
        <div className="mb-10 text-center sm:mb-12">
          <p className="text-xs font-semibold uppercase tracking-widest text-muted-foreground">
            Build in minutes
          </p>
          <h2 className="mt-3 text-2xl font-bold tracking-tight text-foreground sm:text-3xl md:text-4xl">
            See Webild In Action
          </h2>
        </div>

        {/* The video frame. Empty, and labelled as such for assistive tech. */}
        <div
          className="relative aspect-video w-full overflow-hidden rounded-2xl border border-black/[0.07] bg-[var(--clay-sunken)] shadow-[0_1px_3px_rgba(0,0,0,0.05)]"
          role="img"
          aria-label="Product demo video placeholder"
        >
          <div className="absolute inset-0 flex items-center justify-center">
            <span className="text-xs font-medium uppercase tracking-widest text-muted-foreground/60">
              Video coming soon
            </span>
          </div>
        </div>
      </div>
    </section>
  );
}
