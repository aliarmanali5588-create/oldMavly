import Image from "next/image";
import Link from "next/link";
import { ArrowRight, MonitorSmartphone } from "lucide-react";

/**
 * Product Showcase — demonstrates Mavly's multi-device output.
 */
export function ProductShowcaseSection() {
  return (
    <section
      id="showcase"
      className="relative overflow-hidden bg-[#F3F3F3] py-20 sm:py-24 md:py-28"
    >
      <div className="mx-auto max-w-6xl px-4 sm:px-6 lg:px-8">
        <div className="mx-auto mb-14 max-w-2xl text-center sm:mb-18">
          <span className="inline-flex items-center rounded-full bg-white px-3.5 py-1 text-xs font-semibold tracking-wide text-foreground shadow-xs">
            Built for real products
          </span>
          <h2 className="mt-4 text-3xl font-bold tracking-tight text-foreground sm:text-4xl md:text-5xl">
            What can Mavly do for you?
          </h2>
          <p className="mt-4 text-sm leading-relaxed text-muted-foreground sm:text-base">
            From concept to deployment, Mavly handles layout, responsive design, data, and
            publishing so you can focus on your vision.
          </p>
        </div>

        <div className="grid grid-cols-1 items-center gap-12 lg:grid-cols-2 lg:gap-16">
          <div className="mx-auto max-w-xl lg:mx-0">
            <div className="mb-6 flex h-12 w-12 items-center justify-center rounded-2xl bg-[var(--brand-pale-blue)] text-[var(--brand-blue)]">
              <MonitorSmartphone className="h-6 w-6" aria-hidden="true" />
            </div>
            <h3 className="mb-4 text-2xl font-bold tracking-tight text-foreground sm:text-3xl">
              Build websites and mobile apps
            </h3>
            <p className="text-sm leading-relaxed text-muted-foreground sm:text-base">
              Transform your ideas into responsive websites and mobile applications with real-time
              preview, persistent data storage, and instant deployment.
            </p>
            <div className="mt-7">
              <Link href="/features" className="mavly-btn-secondary px-5 py-2.5 text-sm">
                <span>Explore all features</span>
                <ArrowRight className="h-4 w-4" aria-hidden="true" />
              </Link>
            </div>
          </div>

          <div className="w-full min-w-0">
            <div className="overflow-hidden rounded-[26px] border border-border bg-white p-2.5 shadow-md sm:p-3.5">
              <Image
                src="https://ik.imagekit.io/2potcqor3/homepage.webp"
                alt="A book library app built with Mavly, shown in a desktop browser and on a phone"
                width={1536}
                height={1024}
                sizes="(max-width: 1024px) 100vw, 50vw"
                className="h-auto w-full max-w-full rounded-2xl object-contain"
              />
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
