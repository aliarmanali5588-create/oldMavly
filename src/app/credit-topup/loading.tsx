import { Skeleton } from "@/components/ui/skeleton";

/**
 * Matches the credit top-up route's real composition: the sticky header, the
 * two status cards, the ten-package grid and the review card. The page reads
 * the session on the server, so without this the route had no intermediate
 * state between navigation and the fully painted page.
 */
export default function CreditTopupLoading() {
  return (
    <div className="min-h-screen bg-[var(--clay-base)] text-foreground flex flex-col">
      {/* Top Header Placeholder */}
      <header className="sticky top-0 z-50 bg-[color-mix(in_srgb,var(--clay-base)_86%,transparent)] backdrop-blur-md border-b border-[var(--clay-line)]">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 h-16 flex items-center justify-between">
          <div className="flex items-center gap-4 sm:gap-6">
            <Skeleton className="w-8 h-8 rounded-xl bg-[var(--clay-sunken)]" />
            <Skeleton className="w-20 h-5 rounded-md bg-[var(--clay-sunken)]" />
          </div>
          <div className="flex items-center gap-3">
            <Skeleton className="w-8 h-8 rounded-full bg-[var(--clay-sunken)]" />
          </div>
        </div>
      </header>

      <main className="flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 lg:px-8 py-12 sm:py-16">
        {/* Heading + Status Cards Placeholder */}
        <div className="text-center max-w-3xl mx-auto mb-12 sm:mb-16">
          <Skeleton className="w-20 h-4 rounded-full bg-[var(--clay-sunken)] mx-auto mb-4" />
          <Skeleton className="w-80 max-w-full h-11 rounded-lg bg-[var(--clay-sunken)] mx-auto mb-4" />
          <Skeleton className="w-full h-4 rounded-md bg-[var(--clay-sunken)] mb-2" />
          <Skeleton className="w-3/4 h-4 rounded-md bg-[var(--clay-sunken)] mx-auto" />

          <div className="mt-8 grid grid-cols-1 sm:grid-cols-2 gap-4 max-w-2xl mx-auto text-left">
            {[1, 2].map((i) => (
              <div
                key={i}
                className="p-4 rounded-2xl bg-card border border-[var(--clay-line)] shadow-[var(--clay-elev-1)]"
              >
                <Skeleton className="w-32 h-4 rounded-md bg-[var(--clay-sunken)] mb-2.5" />
                <Skeleton className="w-full h-3.5 rounded-md bg-[var(--clay-sunken)] mb-2" />
                <Skeleton className="w-4/5 h-3.5 rounded-md bg-[var(--clay-sunken)] mb-2" />
                <Skeleton className="w-2/3 h-3 rounded-md bg-[var(--clay-sunken)]" />
              </div>
            ))}
          </div>
        </div>

        {/* Ten Package Cards Placeholder */}
        <div className="mb-14">
          <div className="flex items-center justify-between mb-4 px-1">
            <Skeleton className="w-48 h-4 rounded-md bg-[var(--clay-sunken)]" />
            <Skeleton className="w-32 h-4 rounded-md bg-[var(--clay-sunken)]" />
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-5 gap-4 sm:gap-5 items-stretch">
            {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((i) => (
              <div
                key={i}
                className="p-5 rounded-3xl bg-card border border-[var(--clay-line)] shadow-[var(--clay-elev-1)] flex flex-col justify-between h-56"
              >
                <div>
                  <div className="flex items-center justify-between min-h-[22px]">
                    <Skeleton className="w-14 h-3.5 rounded-md bg-[var(--clay-sunken)]" />
                    <Skeleton className="w-10 h-3.5 rounded-md bg-[var(--clay-sunken)]" />
                  </div>
                  <Skeleton className="w-24 h-8 rounded-md bg-[var(--clay-sunken)] mt-4 mb-2" />
                  <Skeleton className="w-full h-3 rounded-md bg-[var(--clay-sunken)]" />
                </div>
                <div className="mt-6 pt-4 border-t border-[var(--clay-line)]">
                  <Skeleton className="w-20 h-5 rounded-md bg-[var(--clay-sunken)] mb-1.5" />
                  <Skeleton className="w-24 h-3 rounded-md bg-[var(--clay-sunken)] mb-3" />
                  <Skeleton className="w-full h-9 rounded-full bg-[var(--clay-sunken)]" />
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* Review Card Placeholder */}
        <div className="max-w-3xl mx-auto rounded-3xl bg-card border border-[var(--clay-line)] shadow-[var(--clay-elev-1)] p-6 sm:p-8">
          <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-6 pb-6 border-b border-[var(--clay-line)]">
            <div className="w-full">
              <Skeleton className="w-40 h-3.5 rounded-md bg-[var(--clay-sunken)] mb-2.5" />
              <Skeleton className="w-56 h-7 rounded-md bg-[var(--clay-sunken)] mb-2.5" />
              <Skeleton className="w-64 max-w-full h-3.5 rounded-md bg-[var(--clay-sunken)]" />
            </div>
            <div className="w-full sm:w-40 shrink-0">
              <Skeleton className="w-32 h-3.5 rounded-md bg-[var(--clay-sunken)] mb-2.5" />
              <Skeleton className="w-28 h-8 rounded-md bg-[var(--clay-sunken)]" />
            </div>
          </div>
          <div className="mt-6 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
            <Skeleton className="w-full sm:max-w-lg h-14 rounded-xl bg-[var(--clay-sunken)]" />
            <Skeleton className="w-full sm:w-48 h-11 rounded-full bg-[var(--clay-sunken)] shrink-0" />
          </div>
        </div>
      </main>
    </div>
  );
}
