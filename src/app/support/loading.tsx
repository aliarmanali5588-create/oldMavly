import { Skeleton } from "@/components/ui/skeleton";

export default function SupportLoading() {
  return (
    <div className="min-h-screen bg-white text-foreground flex flex-col">
      <header className="sticky top-0 z-50 bg-white/88 backdrop-blur-xl border-b border-border">
        <div className="max-w-6xl mx-auto px-4 sm:px-6 lg:px-8 h-16 flex items-center justify-between">
          <div className="flex items-center gap-4">
            <Skeleton className="w-8 h-8 rounded-lg" />
            <Skeleton className="w-20 h-5 rounded-md" />
          </div>
          <div className="flex items-center gap-3">
            <Skeleton className="w-28 h-8 rounded-full" />
            <Skeleton className="w-8 h-8 rounded-full" />
          </div>
        </div>
      </header>

      <main className="max-w-6xl mx-auto px-4 sm:px-6 lg:px-8 py-12 sm:py-16 flex-1 w-full">
        <div className="max-w-2xl mb-12">
          <Skeleton className="w-36 h-6 rounded-full mb-4" />
          <Skeleton className="w-64 h-10 rounded-lg mb-3" />
          <Skeleton className="w-full h-4 rounded-md mb-2" />
          <Skeleton className="w-4/5 h-4 rounded-md" />
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-6 mb-12">
          {[1, 2, 3, 4].map((i) => (
            <div
              key={i}
              className="bg-card rounded-2xl p-6 sm:p-7 border border-border flex flex-col justify-between h-64"
            >
              <div>
                <div className="flex items-center justify-between mb-4">
                  <Skeleton className="w-11 h-11 rounded-2xl" />
                  <Skeleton className="w-20 h-5 rounded-full" />
                </div>
                <Skeleton className="w-48 h-6 rounded-md mb-3" />
                <Skeleton className="w-full h-4 rounded-md mb-2" />
                <Skeleton className="w-3/4 h-4 rounded-md" />
              </div>
              <div className="pt-6 border-t border-border flex items-center justify-between">
                <Skeleton className="w-36 h-5 rounded-md" />
                <Skeleton className="w-24 h-9 rounded-full" />
              </div>
            </div>
          ))}
        </div>
      </main>
    </div>
  );
}
