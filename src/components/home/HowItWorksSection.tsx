import { ArrowUp, Globe, MousePointerClick, Sparkles } from "lucide-react";

const STEPS = [
  {
    number: "01",
    title: "1. Describe your business",
    body: "Tell Mavly what you do, and it designs a custom-looking website tailored to your brand in minutes.",
    preview: (
      <div className="flex h-full w-full flex-col justify-between rounded-xl border border-black/[0.06] bg-white p-4 shadow-xs">
        <div className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
          <Sparkles className="h-3.5 w-3.5 text-[var(--brand-blue)]" aria-hidden="true" />
          <span>Mavly Prompt</span>
        </div>
        <div className="my-2 space-y-1.5">
          <p className="text-xs font-medium text-foreground">
            &ldquo;Build a modern website for my specialty bakery with an online menu.&rdquo;
          </p>
        </div>
        <div className="flex items-center justify-between border-t border-black/[0.06] pt-2.5">
          <span className="rounded-full bg-[var(--brand-pale-blue)] px-2.5 py-0.5 text-[10px] font-semibold text-[var(--brand-blue)]">
            Website
          </span>
          <span className="grid size-6 place-items-center rounded-full bg-[var(--brand-blue)] text-white">
            <ArrowUp className="h-3 w-3" aria-hidden="true" />
          </span>
        </div>
      </div>
    ),
  },
  {
    number: "02",
    title: "2. Edit anything easily",
    body: "Ask the AI for any change, or click any text or image in the live preview to customize it visually.",
    preview: (
      <div className="flex h-full w-full flex-col justify-between rounded-xl border border-black/[0.06] bg-white p-4 shadow-xs">
        <div className="flex items-center justify-between text-xs font-medium text-muted-foreground">
          <span>Visual Editor</span>
          <span className="rounded-md bg-[var(--brand-pale-blue)] px-2 py-0.5 text-[10px] font-semibold text-[var(--brand-blue)]">
            Live
          </span>
        </div>
        <div className="relative my-2 rounded-lg border-2 border-dashed border-[var(--brand-blue)] bg-[var(--brand-pale-blue)]/50 p-2.5">
          <p className="text-xs font-semibold text-foreground">Fresh Sourdough Daily</p>
          <span className="absolute -bottom-2.5 -right-2 grid size-5 place-items-center rounded-full bg-[var(--brand-blue)] text-white shadow-xs">
            <MousePointerClick className="h-3 w-3" aria-hidden="true" />
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          <span className="h-3 w-3 rounded-full bg-black" />
          <span className="h-3 w-3 rounded-full bg-[var(--brand-blue)]" />
          <span className="h-3 w-3 rounded-full bg-[var(--brand-pink)]" />
          <span className="ml-auto text-[10px] text-muted-foreground">Instant sync</span>
        </div>
      </div>
    ),
  },
  {
    number: "03",
    title: "3. Launch your website",
    body: "Publish on a free Mavly subdomain or connect your own custom domain with SSL automatically configured.",
    preview: (
      <div className="flex h-full w-full flex-col justify-between rounded-xl border border-black/[0.06] bg-white p-4 shadow-xs">
        <div className="flex items-center gap-2 rounded-lg bg-[#F3F3F3] px-2.5 py-1.5 text-[11px] font-medium text-foreground">
          <Globe className="h-3.5 w-3.5 text-[var(--brand-blue)]" aria-hidden="true" />
          <span className="truncate">https://yourbrand.com</span>
        </div>
        <div className="my-2 flex items-center justify-between">
          <div>
            <p className="text-xs font-semibold text-foreground">Production live</p>
            <p className="text-[11px] text-muted-foreground">SSL &amp; global edge active</p>
          </div>
          <span className="inline-flex items-center gap-1 rounded-full bg-success-subtle px-2.5 py-0.5 text-[10px] font-semibold text-success-subtle-foreground">
            <span className="h-1.5 w-1.5 rounded-full bg-success" />
            Published
          </span>
        </div>
        <div className="h-1.5 w-full overflow-hidden rounded-full bg-[#F3F3F3]">
          <div className="h-full w-full rounded-full bg-[var(--brand-blue)]" />
        </div>
      </div>
    ),
  },
] as const;

export function HowItWorksSection() {
  return (
    <section className="bg-[#F3F3F3] py-20 sm:py-24 md:py-28">
      <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
        <div className="mx-auto mb-12 max-w-2xl text-center sm:mb-16">
          <span className="inline-flex items-center rounded-full bg-white px-3.5 py-1 text-xs font-semibold tracking-wide text-foreground shadow-xs">
            How it works
          </span>
          <h2 className="mt-4 text-3xl font-bold tracking-tight text-foreground sm:text-4xl md:text-[2.75rem]">
            From prompt to live website
          </h2>
          <p className="mt-3 text-sm leading-relaxed text-muted-foreground sm:text-base">
            Three steps from plain-language idea to a published production site.
          </p>
        </div>

        <div className="grid gap-6 sm:grid-cols-3 lg:gap-8">
          {STEPS.map((step) => (
            <div
              key={step.title}
              className="flex flex-col overflow-hidden rounded-2xl border border-border bg-white shadow-xs transition-[border-color,box-shadow] duration-200 hover:border-[var(--border-strong)] hover:shadow-md"
            >
              <div className="aspect-[16/10] w-full bg-[var(--brand-pale-blue)]/65 p-5">
                {step.preview}
              </div>

              <div className="flex flex-1 flex-col p-6 sm:p-7">
                <span className="font-mono text-xs font-semibold text-[var(--brand-blue)]">
                  {step.number}
                </span>
                <h3 className="mt-1.5 text-lg font-bold tracking-tight text-foreground sm:text-xl">
                  {step.title}
                </h3>
                <p className="mt-2.5 text-sm leading-relaxed text-muted-foreground">{step.body}</p>
              </div>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
