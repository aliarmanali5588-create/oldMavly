/**
 * ═══ LIVE DOCUMENTATION — PROVIDER REGISTRY ═════════════════════════════════
 *
 * Chooses which provider answers a request, and refuses when none can.
 *
 * ── PRIORITY, AND WHY IT IS NOT NEGOTIABLE ──────────────────────────────────
 *
 * Official documentation first, always. A general web search may only be consulted
 * when no official provider can serve the package, and its results are labelled
 * `official: false` so nothing downstream can mistake them for the real thing.
 *
 * ⚠️ THERE IS NO SILENT FALLBACK. If the official provider fails, the caller gets the
 * failure. Quietly substituting a community mirror would mean an agent citing
 * "official documentation" that is not official, which is worse than no answer.
 */

import type {
  DocumentationProvider,
  DocumentationProviderId,
} from "./types";

export interface ProviderRegistryOptions {
  providers: readonly DocumentationProvider[];
  /** Preferred provider id, from config. */
  preferredProvider?: string | null;
}

export class DocumentationProviderRegistry {
  private readonly providers: readonly DocumentationProvider[];
  private readonly preferred: string | null;

  constructor(options: ProviderRegistryOptions) {
    this.providers = options.providers;
    this.preferred = options.preferredProvider ?? null;
  }

  list(): readonly DocumentationProvider[] {
    return this.providers;
  }

  get(id: DocumentationProviderId): DocumentationProvider | null {
    return this.providers.find((provider) => provider.id === id) ?? null;
  }

  /**
   * Official providers that can serve this package, in priority order.
   *
   * The preferred provider is honoured only if it is itself official — a config
   * setting must not be able to promote a community source above an official one.
   */
  officialProvidersFor(packageName: string): DocumentationProvider[] {
    const official = this.providers.filter(
      (provider) => provider.official && provider.supports({ packageName }),
    );
    if (!this.preferred) return official;

    const preferred = official.find((provider) => provider.id === this.preferred);
    if (!preferred) return official;
    return [preferred, ...official.filter((provider) => provider.id !== preferred.id)];
  }

  /** Providers that can serve a URL, official first. */
  providersForUrl(url: string): DocumentationProvider[] {
    return this.providers.filter((provider) => provider.supports({ url }));
  }

  /**
   * Non-official providers, used only when no official provider can serve the
   * package.
   */
  supplementaryProviders(): DocumentationProvider[] {
    return this.providers.filter((provider) => !provider.official);
  }

  hasOfficialSource(packageName: string): boolean {
    return this.officialProvidersFor(packageName).length > 0;
  }
}

/**
 * Build the default registry.
 *
 * The web-search provider is included only when it is configured; an unconfigured
 * provider is not registered at all, so it cannot be selected and then fail with a
 * confusing error.
 */
export function buildProviderRegistry(input: {
  official: DocumentationProvider;
  github?: DocumentationProvider | null;
  webSearch?: DocumentationProvider | null;
  preferredProvider?: string | null;
}): DocumentationProviderRegistry {
  const providers: DocumentationProvider[] = [input.official];
  if (input.github) providers.push(input.github);
  if (input.webSearch) providers.push(input.webSearch);
  return new DocumentationProviderRegistry({
    providers,
    preferredProvider: input.preferredProvider ?? null,
  });
}
