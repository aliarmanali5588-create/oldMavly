import Link from "next/link";
import { ArrowRight } from "lucide-react";

/**
 * ═══ TEMPLATE PREVIEW ═════════════════════════════════════════════════════
 *
 * Five placeholder cards and one link to `/templates`.
 *
 * ⚠️ THESE ARE PLACEHOLDERS, NOT TEMPLATES. There is no template data, no
 * database read, no selection and no generation here. Each card is an empty
 * frame with a neutral skeleton inside it, so the layout is real and the
 * content is honestly absent. Wiring these to a real catalogue is a separate
 * piece of work.
 */

const PLACEHOLDER_COUNT = 5;

export function TemplatePreviewSection() {
  return (
    <section className="bg-white py-16 sm:py-20 md:py-24">
      <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
        <div className="mb-10 text-center sm:mb-12">
          <h2 className="text-2xl font-bold tracking-tight text-foreground sm:text-3xl">
            Pick a template to start from
          </h2>
        </div>

        {/* Five cards: 2 up on a phone, 3 up on a tablet, 5 across on desktop. */}
        <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 sm:gap-5 lg:grid-cols-5">
          {Array.from({ length: PLACEHOLDER_COUNT }, (_, index) => (
            <div
              key={index}
              className="overflow-hidden rounded-xl border border-black/[0.07] bg-white shadow-[0_1px_3px_rgba(0,0,0,0.05)]"
            >
              {/* The preview frame. Empty on purpose — no image, no data. */}
              <div className="relative aspect-[4/3] w-full bg-[var(--clay-sunken)]">
                <div className="absolute inset-0 flex flex-col gap-1.5 p-3">
                  <div className="h-2 w-1/3 rounded-full bg-black/[0.07]" />
                  <div className="h-1.5 w-2/3 rounded-full bg-black/[0.05]" />
                  <div className="mt-auto h-1.5 w-1/2 rounded-full bg-black/[0.05]" />
                </div>
              </div>
              <div className="border-t border-black/[0.06] px-3 py-2.5">
                <div className="h-2 w-2/3 rounded-full bg-black/[0.07]" />
              </div>
            </div>
          ))}
        </div>

        <div className="mt-10 flex justify-center">
          <Link
            href="/templates"
            className="inline-flex items-center gap-1.5 rounded-lg border border-black/[0.09] bg-white px-4 py-2.5 text-sm font-semibold text-foreground transition-colors duration-150 hover:bg-black/[0.03]"
          >
            <span>Explore more templates</span>
            <ArrowRight className="h-4 w-4 shrink-0" aria-hidden="true" />
          </Link>
        </div>
      </div>
    </section>
  );
}
