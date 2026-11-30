/**
 * ═══ MAVLY MCP — DOCUMENTATION TOOLS ════════════════════════════════════════
 *
 * Exposes the Live Documentation subsystem to MCP clients.
 *
 * ── THESE TOOLS ARE THIN, ON PURPOSE ────────────────────────────────────────
 *
 * Every safety property lives in `src/lib/documentation/`: the URL guard decides what
 * may be fetched, the version detector reads the project's real manifests, the cache
 * refuses to present stale content as fresh. These handlers translate an MCP call into
 * a service call and shape the result. If a guard were re-implemented here, the two
 * copies would drift and one of them would be wrong.
 *
 * ⚠️ THE VERSION COMES FROM THE PROJECT, NOT FROM THE CALLER. A client may pass a
 * version, but when it does not, the version is read from the project's lockfile. A
 * model guessing "React 18" when the project pins 19 is exactly the failure this
 * subsystem exists to prevent.
 */

import { z } from "zod";

import {
  DocumentationService,
  type DocumentationBudget,
} from "@/lib/documentation/service";
import { buildProviderRegistry } from "@/lib/documentation/registry";
import { OfficialDocsProvider } from "@/lib/documentation/providers/official-docs";
import { MemoryDocumentationCache } from "@/lib/documentation/cache";
import { readDocumentationConfig } from "@/lib/documentation/config";
import { detectVersion } from "@/lib/documentation/version-detection";
import { listFiles } from "@/lib/mavly/store";

import type { ToolDeclaration } from "../tool-registry";
import type { ToolHandler } from "../executor";

export const MAX_DOC_QUERY_CHARS = 300;
export const MAX_DOC_RESULTS = 10;

// ── Declarations ────────────────────────────────────────────────────────────

export const DOCUMENTATION_TOOL_DECLARATIONS: readonly ToolDeclaration[] = [
  {
    name: "mavly_search_documentation",
    description:
      "Search official documentation for a framework, library or API. Returns source-attributed results with canonical URLs. Use the project's actual pinned version when known.",
    inputSchema: {
      query: z.string().min(2).max(MAX_DOC_QUERY_CHARS),
      packageName: z.string().min(1).max(120).optional(),
      version: z.string().max(40).optional(),
      projectId: z.string().min(1).max(64).optional(),
      limit: z.number().int().min(1).max(MAX_DOC_RESULTS).optional(),
    },
    scope: "read",
    effect: "read-only",
    audience: "both",
    productionAffecting: false,
    idempotent: true,
    usageCategory: "documentation",
    auditEvent: "mcp.tool.read",
    projectScoped: false,
  },
  {
    name: "mavly_get_documentation_page",
    description:
      "Fetch one official documentation page by URL and return its text with code examples. Only allowlisted official documentation hosts are fetched.",
    inputSchema: {
      url: z.string().url().max(2000),
      version: z.string().max(40).optional(),
    },
    scope: "read",
    effect: "read-only",
    audience: "both",
    productionAffecting: false,
    idempotent: true,
    usageCategory: "documentation",
    auditEvent: "mcp.tool.read",
    projectScoped: false,
  },
  {
    name: "mavly_get_package_documentation",
    description:
      "Get documentation for a package at the version the project actually pins, read from its package.json and lockfile. Use this instead of guessing a version.",
    inputSchema: {
      packageName: z.string().min(1).max(120),
      projectId: z.string().min(1).max(64),
      version: z.string().max(40).optional(),
      limit: z.number().int().min(1).max(MAX_DOC_RESULTS).optional(),
    },
    scope: "read",
    effect: "read-only",
    audience: "both",
    productionAffecting: false,
    idempotent: true,
    usageCategory: "documentation",
    auditEvent: "mcp.tool.read",
    projectScoped: true,
  },
];

// ── Service assembly ────────────────────────────────────────────────────────

export interface DocumentationServiceFactoryOptions {
  /** Injected for tests. */
  service?: DocumentationService;
  fetchImpl?: typeof fetch;
  resolve?: (hostname: string) => Promise<string[]>;
  now?: () => number;
}

let sharedService: DocumentationService | null = null;

/**
 * Build (or reuse) the documentation service.
 *
 * The cache is shared across calls so a repeated lookup of the same page does not
 * re-fetch it. The service is stateless apart from that cache, so a module-level
 * instance is safe.
 */
export function getDocumentationService(
  options: DocumentationServiceFactoryOptions = {},
): DocumentationService {
  if (options.service) return options.service;
  if (sharedService) return sharedService;

  const config = readDocumentationConfig();
  const official = new OfficialDocsProvider({
    fetchImpl: options.fetchImpl,
    resolve: options.resolve,
  });

  sharedService = new DocumentationService({
    registry: buildProviderRegistry({ official }),
    cache: new MemoryDocumentationCache(),
    config,
    now: options.now,
  });
  return sharedService;
}

/** Reset the shared instance. Tests only. */
export function resetDocumentationService(): void {
  sharedService = null;
}

// ── Handlers ────────────────────────────────────────────────────────────────

export interface DocumentationToolDependencies {
  service?: DocumentationService;
  /** Injected for tests. */
  resolveProjectVersion?: (projectId: string, packageName: string) => Promise<string | null>;
}

export function buildDocumentationToolHandlers(
  deps: DocumentationToolDependencies = {},
): Map<string, ToolHandler> {
  const handlers = new Map<string, ToolHandler>();

  const service = () => deps.service ?? getDocumentationService();
  const resolveVersion =
    deps.resolveProjectVersion ?? defaultResolveProjectVersion;

  handlers.set("mavly_search_documentation", async (args) => {
    const query = String(args.query ?? "");
    const packageName = typeof args.packageName === "string" ? args.packageName : undefined;
    const limit = typeof args.limit === "number" ? args.limit : 5;

    // ⚠️ A caller-supplied version is used only when it supplied one; otherwise the
    // project's pin wins over any guess.
    let version = typeof args.version === "string" ? args.version : undefined;
    const projectId = typeof args.projectId === "string" ? args.projectId : null;
    if (!version && projectId && packageName) {
      version = (await resolveVersion(projectId, packageName)) ?? undefined;
    }

    const outcome = await service().search({
      query,
      packageName,
      version,
      limit,
    });

    if (outcome.ok === false) {
      return {
        results: [],
        reason: outcome.code,
        message: outcome.message,
        retryable: outcome.retryable,
      };
    }

    return {
      results: outcome.data.map((candidate) => ({
        title: candidate.title,
        url: candidate.url,
        source: candidate.source,
        packageName: candidate.packageName,
        version: candidate.version,
        versionSource: candidate.versionSource,
        score: candidate.score,
      })),
      versionUsed: version ?? null,
      total: outcome.data.length,
    };
  });

  handlers.set("mavly_get_documentation_page", async (args) => {
    const url = String(args.url ?? "");
    const version = typeof args.version === "string" ? args.version : undefined;

    const outcome = await service().getPage({ url, version });

    if (outcome.ok === false) {
      return {
        url,
        reason: outcome.code,
        message: outcome.message,
        retryable: outcome.retryable,
      };
    }

    const page = outcome.data;
    return {
      canonicalUrl: page.canonicalUrl,
      title: page.title,
      source: page.source,
      packageName: page.packageName,
      version: page.version,
      versionMatch: page.versionMatch,
      versionSource: page.versionSource,
      publishedAt: page.publishedAt,
      // ⚠️ The ORIGINAL fetch time, not now. A caller must be able to tell how old
      // this is, which is the whole point of reporting staleness honestly.
      retrievedAt: page.retrievedAt,
      stale: page.stale,
      cacheStatus: page.cacheStatus,
      chunks: page.chunks.map((chunk) => ({
        headingPath: chunk.headingPath,
        text: chunk.text,
        code: chunk.code,
      })),
      warnings: page.warnings,
    };
  });

  handlers.set("mavly_get_package_documentation", async (args, context) => {
    const projectId = context.projectId;
    if (!projectId) throw new Error("missing_project_scope");

    const packageName = String(args.packageName ?? "");
    const limit = typeof args.limit === "number" ? args.limit : 5;

    let version = typeof args.version === "string" ? args.version : undefined;
    let versionSource: "caller" | "project" | "unknown" = version ? "caller" : "unknown";

    if (!version) {
      const detected = await resolveVersion(projectId, packageName);
      if (detected) {
        version = detected;
        versionSource = "project";
      }
    }

    const outcome = await service().getPackageDocumentation({
      packageName,
      version,
      limit,
    });

    if (outcome.ok === false) {
      return {
        packageName,
        version: version ?? null,
        versionSource,
        pages: [],
        reason: outcome.code,
        message: outcome.message,
        retryable: outcome.retryable,
      };
    }

    return {
      packageName,
      version: version ?? null,
      versionSource,
      pages: outcome.data.map((page) => ({
        title: page.title,
        canonicalUrl: page.canonicalUrl,
        version: page.version,
        versionMatch: page.versionMatch,
        retrievedAt: page.retrievedAt,
        stale: page.stale,
        chunks: page.chunks.map((chunk) => ({
          headingPath: chunk.headingPath,
          text: chunk.text,
          code: chunk.code,
        })),
      })),
      total: outcome.data.length,
    };
  });

  return handlers;
}

/**
 * Read a package's pinned version from the project's own manifest and lockfile.
 *
 * ⚠️ RETURNS NULL RATHER THAN A GUESS. A missing version is reported as unknown; it
 * is never filled in with "latest", because "latest" is precisely the wrong answer
 * when the project pins an older major.
 */
async function defaultResolveProjectVersion(
  projectId: string,
  packageName: string,
): Promise<string | null> {
  const files = await listFiles(projectId);
  if (files.ok === false) return null;

  const byPath = new Map(files.data.map((file) => [file.path, file.content]));
  const detection = await detectVersion(
    async (path) => byPath.get(path) ?? null,
    packageName,
  );

  return detection?.version ?? null;
}

export type { DocumentationBudget };
