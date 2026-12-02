import { Skeleton } from "@/components/ui/skeleton";

export default function CreditTopupLoading() {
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

      <main className="flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 lg:px-8 py-12 sm:py-16">
        <div className="text-center max-w-3xl mx-auto mb-12 sm:mb-16">
          <Skeleton className="w-20 h-5 rounded-full mx-auto mb-4" />
          <Skeleton className="w-80 max-w-full h-11 rounded-lg mx-auto mb-4" />
          <Skeleton className="w-full h-4 rounded-md mb-2" />
          <Skeleton className="w-3/4 h-4 rounded-md mx-auto" />

          <div className="mt-8 grid grid-cols-1 sm:grid-cols-2 gap-4 max-w-2xl mx-auto text-left">
            {[1, 2].map((i) => (
              <div key={i} className="p-4 rounded-2xl bg-[#F3F3F3]/70 border border-border">
                <Skeleton className="w-32 h-4 rounded-md mb-2.5" />
                <Skeleton className="w-full h-3.5 rounded-md mb-2" />
                <Skeleton className="w-4/5 h-3.5 rounded-md mb-2" />
                <Skeleton className="w-2/3 h-3 rounded-md" />
              </div>
            ))}
          </div>
        </div>

        <div className="mb-14">
          <div className="flex items-center justify-between mb-4 px-1">
            <Skeleton className="w-48 h-4 rounded-md" />
            <Skeleton className="w-32 h-4 rounded-md" />
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-5 gap-4 sm:gap-5 items-stretch">
            {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((i) => (
              <div
                key={i}
                className="p-5 rounded-2xl bg-card border border-border flex flex-col justify-between h-56"
              >
                <div>
                  <div className="flex items-center justify-between min-h-[22px]">
                    <Skeleton className="w-14 h-3.5 rounded-md" />
                    <Skeleton className="w-10 h-3.5 rounded-md" />
                  </div>
                  <Skeleton className="w-24 h-8 rounded-md mt-4 mb-2" />
                  <Skeleton className="w-full h-3 rounded-md" />
                </div>
                <div className="mt-6 pt-4 border-t border-border">
                  <Skeleton className="w-20 h-5 rounded-md mb-1.5" />
                  <Skeleton className="w-24 h-3 rounded-md mb-3" />
                  <Skeleton className="w-full h-9 rounded-full" />
                </div>
              </div>
            ))}
          </div>
        </div>
      </main>
    </div>
  );
}
