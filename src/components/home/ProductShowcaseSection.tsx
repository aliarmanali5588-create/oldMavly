import Image from "next/image";
import { MonitorSmartphone } from "lucide-react";

/**
 * Product Showcase — the first section under the hero.
 *
 * It answers the one question a visitor asks right after the headline
 * ("what does this actually do?") with a single concrete example: a
 * website/mobile app, described on the left and shown on the right.
 *
 * A server component on purpose — there is no state here, so it ships
 * zero client JavaScript. It reuses the same clay surface, line and
 * elevation tokens as the Capabilities cards so the two sections read
 * as one page.
 */
export function ProductShowcaseSection() {
  return (
    <section
      id="showcase"
      className="relative py-24 sm:py-32 bg-[var(--clay-base)] overflow-hidden"
    >
      <div className="max-w-6xl mx-auto px-4 sm:px-6">
        {/* Section Header */}
        <div className="text-center max-w-2xl mx-auto mb-14 sm:mb-20">
          <h2 className="text-3xl sm:text-4xl md:text-5xl font-black tracking-tight text-foreground leading-tight">
            What can Mavly do for you?
          </h2>
          <p className="mt-4 text-sm sm:text-base text-muted-foreground leading-relaxed font-normal">
            From concept to deployment, Mavly handles every aspect of software
            development so you can focus on what matters most - your vision!
          </p>
        </div>

        {/* Two-column showcase: text left, product image right.
            `grid-cols-1` stacks it text-first on mobile. */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-12 lg:gap-16 items-center">
          {/* Left — Text Content */}
          <div className="max-w-xl mx-auto lg:mx-0">
            <div className="w-12 h-12 rounded-2xl bg-card border border-[var(--clay-line)] shadow-[var(--clay-elev-2)] flex items-center justify-center text-foreground mb-6 transition-[box-shadow] duration-200">
              <MonitorSmartphone className="w-6 h-6" aria-hidden="true" />
            </div>
            <h3 className="text-2xl sm:text-3xl font-bold text-foreground tracking-tight mb-4">
              Build websites and mobile apps
            </h3>
            <p className="text-sm sm:text-base text-muted-foreground leading-relaxed font-normal">
              Transform your ideas into fully functional websites and mobile
              apps with instant deployment, seamless data connections, and
              powerful scalability.
            </p>
          </div>

          {/* Right — Product Image */}
          <div className="w-full min-w-0">
            <div className="rounded-3xl bg-card border border-[var(--clay-line)] shadow-[var(--clay-elev-3)] p-2 sm:p-3 overflow-hidden">
              <Image
                src="https://ik.imagekit.io/2potcqor3/homepage.webp"
                alt="A book library app built with Mavly, shown in a desktop browser and on a phone"
                width={1536}
                height={1024}
                sizes="(max-width: 1024px) 100vw, 50vw"
                className="w-full h-auto max-w-full rounded-2xl object-contain"
              />
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
