/**
 * ═══ MAVLY MCP — PROJECT TOOLS ══════════════════════════════════════════════
 *
 * Declarations and handlers for project and project-file operations.
 *
 * ── EVERY HANDLER DELEGATES ─────────────────────────────────────────────────
 *
 * Reads go through `src/lib/mavly/store.ts`, which runs as the caller's RLS-scoped
 * client. Writes go through `writeFiles`, which is the same function the generation
 * pipeline uses. Nothing here touches `project_files` directly, so MCP cannot become
 * a second, less careful path to the same data.
 *
 * ⚠️ PROJECT IDS ARE NEVER TRUSTED FROM ARGUMENTS. The executor verifies ownership
 * before any handler runs; handlers receive `context.projectId`, which is the
 * verified value, and use that rather than re-reading the argument.
 */

import { createHash } from "node:crypto";

import { z } from "zod";

import { getFile, getProject, listFiles, listProjects, writeFiles } from "@/lib/mavly/store";
import { summarizeProject } from "@/lib/ai/project-context";
import { listMemories } from "@/lib/memory/store";

import type { ToolDeclaration } from "../tool-registry";
import type { ToolHandler } from "../executor";

// ── Limits ──────────────────────────────────────────────────────────────────

export const MAX_FILE_BYTES = 256 * 1024;
export const MAX_FILES_PER_PAGE = 200;
export const MAX_PROJECTS_PER_PAGE = 100;
export const MAX_SEARCH_RESULTS = 50;
export const MAX_SEARCH_QUERY_CHARS = 200;

// ── Declarations ────────────────────────────────────────────────────────────

export const PROJECT_TOOL_DECLARATIONS: readonly ToolDeclaration[] = [
  {
    name: "mavly_list_projects",
    description:
      "List the Mavly projects owned by the authenticated user, most recently updated first. Returns ids, labels and timestamps only.",
    inputSchema: {
      projectType: z.enum(["website", "android"]).optional(),
      limit: z.number().int().min(1).max(MAX_PROJECTS_PER_PAGE).optional(),
    },
    scope: "read",
    effect: "read-only",
    audience: "both",
    productionAffecting: false,
    idempotent: true,
    usageCategory: "project-read",
    auditEvent: "mcp.tool.read",
    projectScoped: false,
  },
  {
    name: "mavly_get_project",
    description:
      "Get one project's metadata (label, description, type, timestamps) by id. Requires ownership.",
    inputSchema: { projectId: z.string().min(1).max(64) },
    scope: "read",
    effect: "read-only",
    audience: "both",
    productionAffecting: false,
    idempotent: true,
    usageCategory: "project-read",
    auditEvent: "mcp.tool.read",
    projectScoped: true,
  },
  {
    name: "mavly_get_project_files",
    description:
      "List a project's file paths with sizes and timestamps, without returning file contents. Use this before reading individual files.",
    inputSchema: {
      projectId: z.string().min(1).max(64),
      prefix: z.string().max(200).optional(),
      limit: z.number().int().min(1).max(MAX_FILES_PER_PAGE).optional(),
    },
    scope: "read",
    effect: "read-only",
    audience: "both",
    productionAffecting: false,
    idempotent: true,
    usageCategory: "project-read",
    auditEvent: "mcp.tool.read",
    projectScoped: true,
  },
  {
    name: "mavly_read_project_file",
    description:
      "Read one file's contents from a project. Refuses paths that escape the project and files over the size limit.",
    inputSchema: {
      projectId: z.string().min(1).max(64),
      path: z.string().min(1).max(400),
    },
    scope: "read",
    effect: "read-only",
    audience: "both",
    productionAffecting: false,
    idempotent: true,
    usageCategory: "project-read",
    auditEvent: "mcp.tool.read",
    projectScoped: true,
  },
  {
    name: "mavly_search_project_files",
    description:
      "Search a project's file contents for a literal string or simple pattern. Returns matching paths with a short excerpt, not whole files.",
    inputSchema: {
      projectId: z.string().min(1).max(64),
      query: z.string().min(1).max(MAX_SEARCH_QUERY_CHARS),
      limit: z.number().int().min(1).max(MAX_SEARCH_RESULTS).optional(),
    },
    scope: "read",
    effect: "read-only",
    audience: "both",
    productionAffecting: false,
    idempotent: true,
    usageCategory: "project-read",
    auditEvent: "mcp.tool.read",
    projectScoped: true,
  },
  {
    name: "mavly_get_project_context",
    description:
      "Get a structural summary of a project: file count, total size, detected framework and entry points. Cheaper than reading every file.",
    inputSchema: { projectId: z.string().min(1).max(64) },
    scope: "read",
    effect: "read-only",
    audience: "both",
    productionAffecting: false,
    idempotent: true,
    usageCategory: "project-read",
    auditEvent: "mcp.tool.read",
    projectScoped: true,
  },
  {
    name: "mavly_get_project_memory",
    description:
      "Get the project's saved agent memory notes, which record decisions and outcomes from earlier runs.",
    inputSchema: {
      projectId: z.string().min(1).max(64),
      limit: z.number().int().min(1).max(50).optional(),
    },
    scope: "read",
    effect: "read-only",
    audience: "both",
    productionAffecting: false,
    idempotent: true,
    usageCategory: "project-read",
    auditEvent: "mcp.tool.read",
    projectScoped: true,
  },
  {
    name: "mavly_write_project_file",
    description:
      "Create or replace one file in a project. Requires the write scope and explicit confirmation. Preserves the project's normal persistence path.",
    inputSchema: {
      projectId: z.string().min(1).max(64),
      path: z.string().min(1).max(400),
      content: z.string().max(MAX_FILE_BYTES),
      /** Optimistic concurrency: the content hash the caller last saw. */
      expectedContentHash: z.string().length(64).optional(),
      /** The approved confirmation id. Omit on the first call to request one. */
      confirmationId: z.string().uuid().optional(),
    },
    scope: "write",
    effect: "mutating",
    audience: "both",
    productionAffecting: false,
    idempotent: true,
    usageCategory: "project-write",
    auditEvent: "mcp.tool.write",
    projectScoped: true,
  },
  {
    name: "mavly_delete_project_file",
    description:
      "Delete one file from a project. Requires the write scope and explicit confirmation.",
    inputSchema: {
      projectId: z.string().min(1).max(64),
      path: z.string().min(1).max(400),
      /** The approved confirmation id. Omit on the first call to request one. */
      confirmationId: z.string().uuid().optional(),
    },
    scope: "write",
    effect: "mutating",
    audience: "both",
    productionAffecting: false,
    idempotent: true,
    usageCategory: "project-write",
    auditEvent: "mcp.tool.write",
    projectScoped: true,
  },
];

// ── Path safety ─────────────────────────────────────────────────────────────

export type PathRejection =
  | "empty"
  | "absolute"
  | "traversal"
  | "backslash"
  | "control_chars"
  | "too_long"
  | "null_byte";

/**
 * Validate a project-relative file path.
 *
 * ⚠️ TRAVERSAL IS REFUSED, NOT NORMALIZED. `../../etc/passwd` and `a/../../b` are
 * rejected outright rather than being resolved to something "safe", because a path
 * that needed resolving was not a legitimate project path to begin with.
 */
export function validateProjectPath(path: string): { ok: true; path: string } | { ok: false; reason: PathRejection } {
  if (typeof path !== "string" || path.trim() === "") return { ok: false, reason: "empty" };
  if (path.length > 400) return { ok: false, reason: "too_long" };
  if (path.includes("\0")) return { ok: false, reason: "null_byte" };
  if (path.includes("\\")) return { ok: false, reason: "backslash" };
  // Control characters can be used to confuse log readers and path parsers.
  if (/[\u0000-\u001f\u007f]/.test(path)) return { ok: false, reason: "control_chars" };
  if (path.startsWith("/")) return { ok: false, reason: "absolute" };

  const segments = path.split("/");
  if (segments.some((segment) => segment === "..")) return { ok: false, reason: "traversal" };
  // `.` segments are noise, not traversal, but they make the stored path ambiguous.
  if (segments.some((segment) => segment === ".")) return { ok: false, reason: "traversal" };

  return { ok: true, path };
}

// ── Handlers ────────────────────────────────────────────────────────────────

export interface ProjectToolDependencies {
  /** Injected for tests. Production uses the store directly. */
  store?: {
    listProjects: typeof listProjects;
    getProject: typeof getProject;
    listFiles: typeof listFiles;
    getFile: typeof getFile;
    writeFiles: typeof writeFiles;
  };
  memory?: { listMemories: typeof listMemories };
}

export function buildProjectToolHandlers(
  deps: ProjectToolDependencies = {},
): Map<string, ToolHandler> {
  const store = deps.store ?? { listProjects, getProject, listFiles, getFile, writeFiles };
  const memory = deps.memory ?? { listMemories };
  const handlers = new Map<string, ToolHandler>();

  handlers.set("mavly_list_projects", async (args, context) => {
    const limit = typeof args.limit === "number" ? args.limit : 50;
    const projectType = args.projectType === "website" || args.projectType === "android" ? args.projectType : undefined;

    const result = await store.listProjects(context.principal.userId, projectType);
    if (result.ok === false) throw new Error("project_list_failed");

    return {
      projects: result.data.slice(0, limit).map((project) => ({
        projectId: project.project_id,
        label: project.label,
        description: project.description,
        projectType: project.project_type,
        createdAt: project.created_at,
        updatedAt: project.updated_at,
      })),
      total: result.data.length,
      truncated: result.data.length > limit,
    };
  });

  handlers.set("mavly_get_project", async (args, context) => {
    // ⚠️ context.projectId is the VERIFIED id. The argument was checked by the
    // executor; using it directly here would re-introduce the trust problem.
    const projectId = context.projectId;
    if (!projectId) throw new Error("missing_project_scope");

    const result = await store.getProject(context.principal.userId, projectId);
    if (result.ok === false) throw new Error("project_read_failed");
    if (result.data === null) throw new Error("project_not_found");

    return {
      projectId: result.data.project_id,
      label: result.data.label,
      description: result.data.description,
      projectType: result.data.project_type,
      createdAt: result.data.created_at,
      updatedAt: result.data.updated_at,
    };
  });

  handlers.set("mavly_get_project_files", async (args, context) => {
    const projectId = context.projectId;
    if (!projectId) throw new Error("missing_project_scope");

    const limit = typeof args.limit === "number" ? args.limit : MAX_FILES_PER_PAGE;
    const prefix = typeof args.prefix === "string" ? args.prefix : null;

    const result = await store.listFiles(projectId);
    if (result.ok === false) throw new Error("file_list_failed");

    const filtered = prefix
      ? result.data.filter((file) => file.path.startsWith(prefix))
      : result.data;

    return {
      files: filtered.slice(0, limit).map((file) => ({
        path: file.path,
        bytes: Buffer.byteLength(file.content, "utf8"),
        updatedAt: file.updated_at,
      })),
      total: filtered.length,
      truncated: filtered.length > limit,
    };
  });

  handlers.set("mavly_read_project_file", async (args, context) => {
    const projectId = context.projectId;
    if (!projectId) throw new Error("missing_project_scope");

    const pathCheck = validateProjectPath(String(args.path ?? ""));
    if (pathCheck.ok === false) throw new Error(`invalid_path:${pathCheck.reason}`);

    const result = await store.getFile(projectId, pathCheck.path);
    if (result.ok === false) throw new Error("file_read_failed");
    if (result.data === null) throw new Error("file_not_found");

    const bytes = Buffer.byteLength(result.data.content, "utf8");
    if (bytes > MAX_FILE_BYTES) {
      return {
        path: result.data.path,
        bytes,
        truncated: true,
        message: `The file is ${bytes} bytes, over the ${MAX_FILE_BYTES} byte limit.`,
      };
    }

    return {
      path: result.data.path,
      content: result.data.content,
      bytes,
      updatedAt: result.data.updated_at,
      truncated: false,
    };
  });

  handlers.set("mavly_search_project_files", async (args, context) => {
    const projectId = context.projectId;
    if (!projectId) throw new Error("missing_project_scope");

    const query = String(args.query ?? "");
    const limit = typeof args.limit === "number" ? args.limit : 20;
    if (query.trim() === "") throw new Error("empty_query");

    const result = await store.listFiles(projectId);
    if (result.ok === false) throw new Error("file_list_failed");

    const needle = query.toLowerCase();
    const matches: { path: string; line: number; excerpt: string }[] = [];

    for (const file of result.data) {
      if (matches.length >= limit) break;
      const lines = file.content.split("\n");
      for (let index = 0; index < lines.length; index += 1) {
        if (matches.length >= limit) break;
        const line = lines[index];
        const position = line.toLowerCase().indexOf(needle);
        if (position === -1) continue;
        // A bounded excerpt around the hit, so a match inside a minified file does
        // not return a megabyte of context.
        const start = Math.max(0, position - 60);
        const excerpt = line.slice(start, start + 200);
        matches.push({ path: file.path, line: index + 1, excerpt });
      }
    }

    return { query, matches, truncated: matches.length >= limit };
  });

  handlers.set("mavly_get_project_context", async (_args, context) => {
    const projectId = context.projectId;
    if (!projectId) throw new Error("missing_project_scope");

    const result = await store.listFiles(projectId);
    if (result.ok === false) throw new Error("file_list_failed");

    const files = result.data.map((file) => ({ path: file.path, content: file.content }));
    const summary = summarizeProject(files);

    return {
      fileCount: files.length,
      totalBytes: files.reduce((sum, file) => sum + Buffer.byteLength(file.content, "utf8"), 0),
      summary,
    };
  });

  handlers.set("mavly_get_project_memory", async (args, context) => {
    const projectId = context.projectId;
    if (!projectId) throw new Error("missing_project_scope");

    const limit = typeof args.limit === "number" ? args.limit : 20;

    // ⚠️ Reads the notes directly rather than assembling a generation-time context:
    // the context builder needs a prompt and the project's files, and an MCP client
    // asking "what did we decide" does not have either.
    const result = await memory.listMemories({
      projectId,
      userId: context.principal.userId,
      activeOnly: true,
      limit,
    });
    if (result.ok === false) throw new Error("memory_read_failed");

    return {
      notes: result.data.map((note) => ({
        id: note.id,
        category: note.category,
        content: note.content,
        provenance: note.provenance,
        sourceKind: note.source_kind,
        authority: note.authority,
        approvalState: note.approval_state,
        confidence: note.confidence,
        revision: note.revision,
        createdAt: note.created_at,
        updatedAt: note.updated_at,
      })),
      total: result.data.length,
    };
  });

  handlers.set("mavly_write_project_file", async (args, context) => {
    const projectId = context.projectId;
    if (!projectId) throw new Error("missing_project_scope");

    const pathCheck = validateProjectPath(String(args.path ?? ""));
    if (pathCheck.ok === false) throw new Error(`invalid_path:${pathCheck.reason}`);

    const content = String(args.content ?? "");
    if (Buffer.byteLength(content, "utf8") > MAX_FILE_BYTES) {
      throw new Error("file_too_large");
    }

    // ⚠️ OPTIMISTIC CONCURRENCY. When the caller supplies the hash it last saw, a
    // mismatch means someone else changed the file. Overwriting silently would lose
    // their work; refusing lets the caller re-read and merge.
    const expected = typeof args.expectedContentHash === "string" ? args.expectedContentHash : null;
    if (expected) {
      const current = await store.getFile(projectId, pathCheck.path);
      if (current.ok === false) throw new Error("file_read_failed");
      const currentHash = current.data
        ? hashContent(current.data.content)
        : null;
      if (currentHash !== expected) {
        throw new Error("content_conflict");
      }
    }

    const write = await store.writeFiles(
      context.principal.userId,
      projectId,
      [{ path: pathCheck.path, content }],
      [],
    );
    if (write.ok === false) throw new Error("file_write_failed");

    return {
      path: pathCheck.path,
      bytes: Buffer.byteLength(content, "utf8"),
      contentHash: hashContent(content),
      written: true,
    };
  });

  handlers.set("mavly_delete_project_file", async (args, context) => {
    const projectId = context.projectId;
    if (!projectId) throw new Error("missing_project_scope");

    const pathCheck = validateProjectPath(String(args.path ?? ""));
    if (pathCheck.ok === false) throw new Error(`invalid_path:${pathCheck.reason}`);

    const write = await store.writeFiles(context.principal.userId, projectId, [], [pathCheck.path]);
    if (write.ok === false) throw new Error("file_delete_failed");

    return { path: pathCheck.path, deleted: true };
  });

  return handlers;
}

/** Matches `hashFileContent` in src/lib/mavly/checkpoints.ts. */
function hashContent(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}
