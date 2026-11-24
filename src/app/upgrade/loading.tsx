import { Skeleton } from "@/components/ui/skeleton";

/**
 * Matches the upgrade route's real composition: the sticky header, the
 * four-card plan grid rendered by `PricingSection`, and the credit top-up
 * banner beneath it. The page reads the session on the server, so without this
 * the route went from blank to fully painted with no intermediate state.
 */
export default function UpgradeLoading() {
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

      <main className="flex-1">
        {/* Section Header Placeholder */}
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 pt-12 sm:pt-16 pb-12">
          <div className="max-w-2xl mx-auto text-center">
            <Skeleton className="w-24 h-4 rounded-full bg-[var(--clay-sunken)] mx-auto mb-4" />
            <Skeleton className="w-72 max-w-full h-10 rounded-lg bg-[var(--clay-sunken)] mx-auto mb-4" />
            <Skeleton className="w-full h-4 rounded-md bg-[var(--clay-sunken)] mb-2" />
            <Skeleton className="w-4/5 h-4 rounded-md bg-[var(--clay-sunken)] mx-auto" />
            <Skeleton className="w-56 h-11 rounded-full bg-[var(--clay-sunken)] mx-auto mt-8" />
          </div>
        </div>

        {/* Four Plan Cards Placeholder */}
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 pb-20">
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-6 items-stretch">
            {[1, 2, 3, 4].map((i) => (
              <div
                key={i}
                className="bg-card rounded-3xl p-6 sm:p-7 border border-[var(--clay-line)] shadow-[var(--clay-elev-1)] flex flex-col justify-between h-[26rem]"
              >
                <div>
                  <div className="flex items-center justify-between mb-4">
                    <Skeleton className="w-16 h-4 rounded-md bg-[var(--clay-sunken)]" />
                    <Skeleton className="w-20 h-5 rounded-full bg-[var(--clay-sunken)]" />
                  </div>
                  <Skeleton className="w-32 h-7 rounded-md bg-[var(--clay-sunken)] mb-3" />
                  <Skeleton className="w-full h-3.5 rounded-md bg-[var(--clay-sunken)] mb-2" />
                  <Skeleton className="w-2/3 h-3.5 rounded-md bg-[var(--clay-sunken)]" />
                  <Skeleton className="w-28 h-9 rounded-md bg-[var(--clay-sunken)] mt-6" />
                </div>
                <div className="mt-6 pt-5 border-t border-[var(--clay-line)]">
                  <div className="space-y-2.5">
                    {[1, 2, 3, 4, 5].map((row) => (
                      <Skeleton
                        key={row}
                        className="w-full h-3.5 rounded-md bg-[var(--clay-sunken)]"
                      />
                    ))}
                  </div>
                  <Skeleton className="w-full h-10 rounded-full bg-[var(--clay-sunken)] mt-6" />
                </div>
              </div>
            ))}
          </div>
        </div>
      </main>
    </div>
  );
}
