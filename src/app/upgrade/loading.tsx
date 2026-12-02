import { Skeleton } from "@/components/ui/skeleton";

export default function UpgradeLoading() {
  return (
    <div className="min-h-screen bg-white text-foreground flex flex-col">
      <header className="sticky top-0 z-50 bg-white/88 backdrop-blur-xl border-b border-border">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 h-16 flex items-center justify-between">
          <div className="flex items-center gap-4 sm:gap-6">
            <Skeleton className="w-8 h-8 rounded-lg" />
            <Skeleton className="w-20 h-5 rounded-md" />
          </div>
          <div className="flex items-center gap-3">
            <Skeleton className="w-8 h-8 rounded-full" />
          </div>
        </div>
      </header>

      <main className="flex-1">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 pt-12 sm:pt-16 pb-12">
          <div className="max-w-2xl mx-auto text-center">
            <Skeleton className="w-24 h-5 rounded-full mx-auto mb-4" />
            <Skeleton className="w-72 max-w-full h-10 rounded-lg mx-auto mb-4" />
            <Skeleton className="w-full h-4 rounded-md mb-2" />
            <Skeleton className="w-4/5 h-4 rounded-md mx-auto" />
            <Skeleton className="w-56 h-11 rounded-full mx-auto mt-8" />
          </div>
        </div>

        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 pb-20">
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-6 items-stretch">
            {[1, 2, 3, 4].map((i) => (
              <div
                key={i}
                className="bg-card rounded-2xl p-6 sm:p-7 border border-border flex flex-col justify-between h-[26rem]"
              >
                <div>
                  <div className="flex items-center justify-between mb-4">
                    <Skeleton className="w-16 h-4 rounded-md" />
                    <Skeleton className="w-20 h-5 rounded-full" />
                  </div>
                  <Skeleton className="w-32 h-7 rounded-md mb-3" />
                  <Skeleton className="w-full h-3.5 rounded-md mb-2" />
                  <Skeleton className="w-2/3 h-3.5 rounded-md" />
                  <Skeleton className="w-28 h-9 rounded-md mt-6" />
                </div>
                <div className="mt-6 pt-5 border-t border-border">
                  <div className="space-y-2.5">
                    {[1, 2, 3, 4, 5].map((row) => (
                      <Skeleton key={row} className="w-full h-3.5 rounded-md" />
                    ))}
                  </div>
                  <Skeleton className="w-full h-10 rounded-full mt-6" />
                </div>
              </div>
            ))}
          </div>
        </div>
      </main>
    </div>
  );
}
