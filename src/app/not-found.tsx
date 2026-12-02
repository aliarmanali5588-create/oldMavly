import Link from "next/link";
import { Button } from "@/components/ui/button";

export default function NotFound() {
  return (
    <div className="flex min-h-screen items-center justify-center bg-white px-4">
      <div className="w-full max-w-md rounded-3xl border border-border bg-white p-8 text-center shadow-lg sm:p-10">
        <div className="mx-auto mb-6 flex size-16 items-center justify-center rounded-2xl border border-border bg-[var(--brand-pale-blue)] font-mono text-lg font-bold text-[var(--brand-blue)]">
          404
        </div>
        <h1 className="text-2xl font-bold tracking-tight text-foreground">Page not found</h1>
        <p className="mt-3 text-sm leading-relaxed text-muted-foreground">
          Sorry, we couldn&apos;t find the page you&apos;re looking for. Please check the URL or
          navigate back to the homepage.
        </p>
        <div className="mt-8">
          <Button asChild size="lg" className="rounded-full px-7">
            <Link href="/">Go back home</Link>
          </Button>
        </div>
      </div>
    </div>
  );
}
