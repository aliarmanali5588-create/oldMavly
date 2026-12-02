/**
 * ═══ HOW IT WORKS ═════════════════════════════════════════════════════════
 *
 * Three cards, the supplied copy verbatim, and an empty image frame per card.
 *
 * ⚠️ THE FRAMES ARE EMPTY ON PURPOSE. The images are added later, so each card
 * renders a neutral placeholder of the right proportions rather than a stock
 * photo, an icon standing in for a screenshot, or a generated image.
 *
 * ⚠️ THE COPY IS NOT PARAPHRASED. It is the supplied text, including the
 * numbering in the headings.
 */

const STEPS = [
  {
    title: "1. Describe your business",
    body: "Tell Webild what you do, and it designs a custom-looking website for you in minutes.",
  },
  {
    title: "2. Edit anything easily",
    body: "Ask the AI for any change, or click any text or image and edit it like a Google Doc.",
  },
  {
    title: "3. Launch your website",
    body: "Publish on a free domain or your own, with secure hosting and SEO already set up.",
  },
];

export function HowItWorksSection() {
  return (
    <section className="bg-[var(--clay-base)] py-16 sm:py-20 md:py-24">
      <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
        <div className="mb-10 text-center sm:mb-14">
          <h2 className="text-2xl font-bold tracking-tight text-foreground sm:text-3xl md:text-4xl">
            How it works
          </h2>
        </div>

        <div className="grid gap-6 sm:grid-cols-3 sm:gap-6 lg:gap-8">
          {STEPS.map((step) => (
            <div
              key={step.title}
              className="overflow-hidden rounded-2xl border border-black/[0.07] bg-white shadow-[0_1px_3px_rgba(0,0,0,0.05)]"
            >
              {/* Image frame — empty until the real screenshots land. */}
              <div className="aspect-[16/10] w-full bg-[var(--clay-sunken)]" aria-hidden="true" />

              <div className="p-5 sm:p-6">
                <h3 className="text-base font-semibold tracking-tight text-foreground sm:text-lg">
                  {step.title}
                </h3>
                <p className="mt-2 text-sm leading-relaxed text-muted-foreground">{step.body}</p>
              </div>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
