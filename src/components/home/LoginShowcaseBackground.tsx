"use client";

/**
 * ═══ THE LOGIN BACKDROP ═══════════════════════════════════════════════════
 *
 * The scrolling showcase strips behind the sign-in page.
 *
 * ⚠️ THIS MOVED OUT OF `HeroSection.tsx` AND WAS NOT REWRITTEN. The homepage
 * hero no longer uses it — the redesign replaced the carousel with a single
 * scenic banner — but `/login` still renders it, and `/login` is out of scope
 * for this change. Keeping it in its own module means the login page keeps
 * exactly the backdrop it had, byte for byte, while the homepage is free of it.
 */

import { useState, useEffect } from "react";
import Image from "next/image";

// ── Complete 23 ImageKit Assets Data Source ───────────────────────────────────
export interface ShowcaseAsset {
  id: string;
  url: string;
  label: string;
  aspectClass: string;
  widthClass: string;
  staticRotDeg: number;
}

export const HERO_SHOWCASE_ASSETS: ShowcaseAsset[] = [
  // Group A (Upper-Left Strip: Assets 01 to 11)
  {
    id: "img-01",
    url: "https://ik.imagekit.io/2potcqor3/Screenshot%202026-10-23%20at%2011.14.03%E2%80%AFAM_converted.webp",
    label: "Artisanal Bakery & Bakehouse",
    aspectClass: "aspect-[16/9.2]",
    widthClass: "w-[320px] sm:w-[410px] md:w-[470px] lg:w-[530px] xl:w-[570px]",
    staticRotDeg: -1.2,
  },
  {
    id: "img-02",
    url: "https://ik.imagekit.io/2potcqor3/Screenshot%202026-10-23%20at%2011.16.18%E2%80%AFAM_converted.webp",
    label: "Farrow & Reid Advisory",
    aspectClass: "aspect-[16/9.2]",
    widthClass: "w-[300px] sm:w-[380px] md:w-[440px] lg:w-[500px] xl:w-[540px]",
    staticRotDeg: 0.8,
  },
  {
    id: "img-03",
    url: "https://ik.imagekit.io/2potcqor3/Screenshot%202026-10-23%20at%2011.09.18%20AM.webp",
    label: "Evervale Studio — Marketing",
    aspectClass: "aspect-[16/9.2]",
    widthClass: "w-[330px] sm:w-[420px] md:w-[480px] lg:w-[540px] xl:w-[580px]",
    staticRotDeg: -0.6,
  },
  {
    id: "img-04",
    url: "https://ik.imagekit.io/2potcqor3/Screenshot%202026-10-23%20at%2011.16.30%E2%80%AFAM_converted.webp",
    label: "CogniBloom — Curiosity & Education",
    aspectClass: "aspect-[16/9.2]",
    widthClass: "w-[310px] sm:w-[390px] md:w-[450px] lg:w-[510px] xl:w-[550px]",
    staticRotDeg: 1.0,
  },
  {
    id: "img-05",
    url: "https://ik.imagekit.io/2potcqor3/Screenshot%202026-10-23%20at%2011.09.03%20AM.webp",
    label: "SonnenBloom Kinderhaus",
    aspectClass: "aspect-[16/9.2]",
    widthClass: "w-[320px] sm:w-[410px] md:w-[470px] lg:w-[530px] xl:w-[570px]",
    staticRotDeg: -0.9,
  },
  {
    id: "img-06",
    url: "https://ik.imagekit.io/2potcqor3/Screenshot%202026-10-23%20at%2011.10.21%20AM.webp",
    label: "GH Getaway — Vacation Retreat",
    aspectClass: "aspect-[16/9.2]",
    widthClass: "w-[300px] sm:w-[380px] md:w-[440px] lg:w-[500px] xl:w-[540px]",
    staticRotDeg: 0.6,
  },
  {
    id: "img-07",
    url: "https://ik.imagekit.io/2potcqor3/Screenshot%202026-10-23%20at%2011.10.05%20AM.webp",
    label: "Starkwater Plumbing",
    aspectClass: "aspect-[16/9.2]",
    widthClass: "w-[330px] sm:w-[420px] md:w-[480px] lg:w-[540px] xl:w-[580px]",
    staticRotDeg: -1.0,
  },
  {
    id: "img-08",
    url: "https://ik.imagekit.io/2potcqor3/Screenshot%202026-10-23%20at%2011.12.32%E2%80%AFAM_converted.webp",
    label: "Vector Transit Logistics",
    aspectClass: "aspect-[16/9.2]",
    widthClass: "w-[310px] sm:w-[400px] md:w-[460px] lg:w-[520px] xl:w-[560px]",
    staticRotDeg: 0.7,
  },
  {
    id: "img-09",
    url: "https://ik.imagekit.io/2potcqor3/Screenshot%202026-10-23%20at%2011.13.41%E2%80%AFAM_converted.webp",
    label: "Little Rainbow Daycare & Nursery",
    aspectClass: "aspect-[16/9.2]",
    widthClass: "w-[320px] sm:w-[410px] md:w-[470px] lg:w-[530px] xl:w-[570px]",
    staticRotDeg: -0.7,
  },
  {
    id: "img-10",
    url: "https://ik.imagekit.io/2potcqor3/Screenshot%202026-10-23%20at%2011.15.37%E2%80%AFAM_converted.webp",
    label: "Newel Remodeling & Architecture",
    aspectClass: "aspect-[16/9.2]",
    widthClass: "w-[300px] sm:w-[380px] md:w-[440px] lg:w-[500px] xl:w-[540px]",
    staticRotDeg: 0.9,
  },
  {
    id: "img-11",
    url: "https://ik.imagekit.io/2potcqor3/Screenshot%202026-10-23%20at%2011.15.54%E2%80%AFAM_converted.webp",
    label: "CJ7a Event Experiences",
    aspectClass: "aspect-[16/9.2]",
    widthClass: "w-[330px] sm:w-[420px] md:w-[480px] lg:w-[540px] xl:w-[580px]",
    staticRotDeg: -1.1,
  },

  // Group B (Bottom-Right Strip: Assets 12 to 23)
  {
    id: "img-12",
    url: "https://ik.imagekit.io/2potcqor3/Screenshot%202026-10-23%20at%2011.17.36%E2%80%AFAM_converted.webp",
    label: "Solstice Detailing Automotive",
    aspectClass: "aspect-[16/9.2]",
    widthClass: "w-[330px] sm:w-[420px] md:w-[480px] lg:w-[540px] xl:w-[580px]",
    staticRotDeg: 1.1,
  },
  {
    id: "img-13",
    url: "https://ik.imagekit.io/2potcqor3/Screenshot%202026-10-23%20at%2011.11.38%E2%80%AFAM_converted.webp",
    label: "Palmer Therapeutic Bodywork",
    aspectClass: "aspect-[16/9.2]",
    widthClass: "w-[310px] sm:w-[390px] md:w-[450px] lg:w-[510px] xl:w-[550px]",
    staticRotDeg: -0.8,
  },
  {
    id: "img-14",
    url: "https://ik.imagekit.io/2potcqor3/Screenshot%202026-10-23%20at%2011.10.56%E2%80%AFAM_converted.webp",
    label: "All Letters Editorial Journal",
    aspectClass: "aspect-[16/9.2]",
    widthClass: "w-[320px] sm:w-[410px] md:w-[470px] lg:w-[530px] xl:w-[570px]",
    staticRotDeg: 0.7,
  },
  {
    id: "img-15",
    url: "https://ik.imagekit.io/2potcqor3/Screenshot%202026-10-23%20at%2011.18.17%E2%80%AFAM_converted.webp",
    label: "Momentum Connect Talent Advisory",
    aspectClass: "aspect-[16/9.2]",
    widthClass: "w-[300px] sm:w-[380px] md:w-[440px] lg:w-[500px] xl:w-[540px]",
    staticRotDeg: -1.0,
  },
  {
    id: "img-16",
    url: "https://ik.imagekit.io/2potcqor3/Screenshot%202026-10-23%20at%2011.13.23%E2%80%AFAM_converted.webp",
    label: "Oakhaven Light Fellowship",
    aspectClass: "aspect-[16/9.2]",
    widthClass: "w-[330px] sm:w-[420px] md:w-[480px] lg:w-[540px] xl:w-[580px]",
    staticRotDeg: 0.9,
  },
  {
    id: "img-17",
    url: "https://ik.imagekit.io/2potcqor3/Screenshot%202026-10-23%20at%2011.12.59%E2%80%AFAM_converted.webp",
    label: "Waggenburg Kennels",
    aspectClass: "aspect-[16/9.2]",
    widthClass: "w-[310px] sm:w-[400px] md:w-[460px] lg:w-[520px] xl:w-[560px]",
    staticRotDeg: -0.6,
  },
  {
    id: "img-18",
    url: "https://ik.imagekit.io/2potcqor3/Screenshot%202026-10-23%20at%2011.17.16%E2%80%AFAM_converted.webp",
    label: "Skyline Coming Soon",
    aspectClass: "aspect-[16/9.2]",
    widthClass: "w-[320px] sm:w-[410px] md:w-[470px] lg:w-[530px] xl:w-[570px]",
    staticRotDeg: 1.0,
  },
  {
    id: "img-19",
    url: "https://ik.imagekit.io/2potcqor3/Screenshot%202026-10-23%20at%2011.10.37%E2%80%AFAM_converted.webp",
    label: "Galvanic Electrical Energy",
    aspectClass: "aspect-[16/9.2]",
    widthClass: "w-[300px] sm:w-[380px] md:w-[440px] lg:w-[500px] xl:w-[540px]",
    staticRotDeg: -0.7,
  },
  {
    id: "img-20",
    url: "https://ik.imagekit.io/2potcqor3/Screenshot%202026-10-23%20at%2011.11.12%E2%80%AFAM_converted.webp",
    label: "Weaver of Worlds Literature",
    aspectClass: "aspect-[16/9.2]",
    widthClass: "w-[330px] sm:w-[420px] md:w-[480px] lg:w-[540px] xl:w-[580px]",
    staticRotDeg: 0.8,
  },
  {
    id: "img-21",
    url: "https://ik.imagekit.io/2potcqor3/Screenshot%202026-10-23%20at%2011.14.32%E2%80%AFAM_converted.webp",
    label: "Lustro James Luxury Detailing",
    aspectClass: "aspect-[16/9.2]",
    widthClass: "w-[310px] sm:w-[390px] md:w-[450px] lg:w-[510px] xl:w-[550px]",
    staticRotDeg: -1.2,
  },
  {
    id: "img-22",
    url: "https://ik.imagekit.io/2potcqor3/Screenshot%202026-10-23%20at%2011.17.57%E2%80%AFAM_converted.webp",
    label: "The Lumina — Midnight Tides",
    aspectClass: "aspect-[16/9.2]",
    widthClass: "w-[320px] sm:w-[410px] md:w-[470px] lg:w-[530px] xl:w-[570px]",
    staticRotDeg: 0.6,
  },
  {
    id: "img-23",
    url: "https://ik.imagekit.io/2potcqor3/Screenshot%202026-10-23%20at%2011.09.38%20AM.webp",
    label: "Miroir Refined Hair Salon",
    aspectClass: "aspect-[16/9.2]",
    widthClass: "w-[320px] sm:w-[410px] md:w-[470px] lg:w-[530px] xl:w-[570px]",
    staticRotDeg: -0.8,
  },
];

// Distribution: Group A has 11 unique assets (0..11); Group B has 12 unique assets (11..23)
const GROUP_A_ASSETS = HERO_SHOWCASE_ASSETS.slice(0, 11);
const GROUP_B_ASSETS = HERO_SHOWCASE_ASSETS.slice(11, 23);

// Shared cache of loaded image URLs to prevent duplicate requests and flash of unstyled content
// across clones, component re-renders, and route transitions (homepage <-> login).
const GLOBAL_LOADED_URLS = new Set<string>();

/**
 * Progressively preloads upcoming off-screen animated images in small staged batches
 * shortly before they rotate into view, avoiding network saturation during initial hero render.
 */
function useStagedPreload(assetsA: ShowcaseAsset[], assetsB: ShowcaseAsset[]) {
  useEffect(() => {
    // Collect off-screen upcoming URLs (skipping the first 2 visible cards of each track)
    const upcomingUrls: string[] = [];
    const maxLen = Math.max(assetsA.length, assetsB.length);
    for (let i = 2; i < maxLen; i++) {
      if (i < assetsA.length) upcomingUrls.push(assetsA[i].url);
      if (i < assetsB.length) upcomingUrls.push(assetsB[i].url);
    }

    const unqueued = upcomingUrls.filter((url) => !GLOBAL_LOADED_URLS.has(url));
    if (unqueued.length === 0) return;

    // Load 2 images every 2.5 seconds (matching the ~3.8s per-card drift speed)
    const BATCH_SIZE = 2;
    const INTERVAL_MS = 2500;
    const timeouts: ReturnType<typeof setTimeout>[] = [];

    for (let i = 0; i < unqueued.length; i += BATCH_SIZE) {
      const batch = unqueued.slice(i, i + BATCH_SIZE);
      const delay = (i / BATCH_SIZE + 1) * INTERVAL_MS;
      const tid = setTimeout(() => {
        batch.forEach((url) => {
          if (GLOBAL_LOADED_URLS.has(url)) return;
          const img = new window.Image();
          img.src = url;
          img.onload = () => GLOBAL_LOADED_URLS.add(url);
          img.onerror = () => {};
        });
      }, delay);
      timeouts.push(tid);
    }

    return () => {
      timeouts.forEach(clearTimeout);
    };
  }, [assetsA, assetsB]);
}

/**
 * Free-flowing website preview screenshot for the animated showcase tracks
 */
function HeroCard({
  card,
  isClone = false,
  priority = false,
}: {
  card: ShowcaseAsset;
  isClone?: boolean;
  priority?: boolean;
}) {
  const [isLoaded, setIsLoaded] = useState(() => GLOBAL_LOADED_URLS.has(card.url));
  const [hasError, setHasError] = useState(false);

  useEffect(() => {
    if (GLOBAL_LOADED_URLS.has(card.url)) {
      setIsLoaded(true);
    }
  }, [card.url]);

  // Gracefully handle failed requests without leaving broken icons or empty white cards
  if (hasError) {
    return null;
  }

  return (
    <div
      className={`shrink-0 ${card.widthClass} select-none pointer-events-none`}
      style={{
        transform: `rotate(${card.staticRotDeg}deg)`,
      }}
      aria-hidden={isClone}
    >
      <div
        className={`relative w-full ${card.aspectClass} rounded-xl sm:rounded-2xl overflow-hidden bg-card border border-[var(--clay-line)] shadow-[var(--clay-elev-3)] transition-opacity duration-500 ease-out ${
          isLoaded ? "opacity-100" : "opacity-0"
        }`}
      >
        <Image
          src={card.url}
          alt={isClone ? "" : card.label}
          fill
          unoptimized
          sizes="(max-width: 640px) 340px, (max-width: 1024px) 500px, 600px"
          priority={priority}
          loading={priority ? "eager" : "lazy"}
          className="object-contain object-top"
          referrerPolicy="no-referrer"
          onLoad={() => {
            GLOBAL_LOADED_URLS.add(card.url);
            setIsLoaded(true);
          }}
          onError={() => {
            setHasError(true);
          }}
        />
      </div>
    </div>
  );
}

function ShowcaseTrack({
  assets,
  direction,
  priorityFirstTwo = false,
}: {
  assets: ShowcaseAsset[];
  direction: "left" | "right";
  priorityFirstTwo?: boolean;
}) {
  return (
    <div className={`flex w-max ${direction === "left" ? "mavly-track-left" : "mavly-track-right"}`}>
      <div className="flex gap-5 sm:gap-6 pr-5 sm:pr-6 shrink-0 items-center">
        {assets.map((card, idx) => (
          <HeroCard key={card.id} card={card} priority={priorityFirstTwo && idx < 2} />
        ))}
      </div>
      <div className="flex gap-5 sm:gap-6 pr-5 sm:pr-6 shrink-0 items-center" aria-hidden="true">
        {assets.map((card) => (
          <HeroCard key={`clone-${direction}-${card.id}`} card={card} isClone />
        ))}
      </div>
    </div>
  );
}

export function HeroShowcaseBackground({ variant = "hero" }: { variant?: "hero" | "login" }) {
  useStagedPreload(GROUP_A_ASSETS, GROUP_B_ASSETS);

  if (variant === "login") {
    return (
      <div className="absolute inset-0 z-0 overflow-hidden pointer-events-none select-none" aria-hidden="true">
        <div className="absolute -top-8 sm:-top-12 -left-[6%] sm:-left-[4%] w-full sm:w-[65vw] lg:w-[55vw] max-w-[900px] overflow-hidden pointer-events-none opacity-80 sm:opacity-90 [mask-image:linear-gradient(to_right,black_70%,transparent)]">
          <ShowcaseTrack assets={GROUP_A_ASSETS} direction="left" priorityFirstTwo />
        </div>
        <div className="absolute -bottom-10 sm:-bottom-14 -right-[6%] sm:-right-[4%] w-full sm:w-[65vw] lg:w-[55vw] max-w-[900px] overflow-hidden pointer-events-none opacity-80 sm:opacity-90 [mask-image:linear-gradient(to_left,black_70%,transparent)] hidden sm:block">
          <ShowcaseTrack assets={GROUP_B_ASSETS} direction="right" priorityFirstTwo />
        </div>
      </div>
    );
  }

  return (
    <>
      <div
        className="absolute top-2 sm:top-5 md:top-8 left-0 w-full sm:w-[58vw] lg:w-[52vw] xl:w-[48vw] max-w-[950px] overflow-hidden pointer-events-none z-10 opacity-90 sm:opacity-95 lg:opacity-100 [mask-image:linear-gradient(to_right,black_75%,transparent)]"
        aria-hidden="true"
      >
        <ShowcaseTrack assets={GROUP_A_ASSETS} direction="left" priorityFirstTwo />
      </div>
      <div
        className="absolute bottom-2 sm:bottom-5 md:bottom-8 right-0 w-full sm:w-[58vw] lg:w-[52vw] xl:w-[48vw] max-w-[950px] overflow-hidden pointer-events-none z-10 opacity-90 sm:opacity-95 lg:opacity-100 [mask-image:linear-gradient(to_left,black_75%,transparent)]"
        aria-hidden="true"
      >
        <ShowcaseTrack assets={GROUP_B_ASSETS} direction="right" priorityFirstTwo />
      </div>
    </>
  );
}

