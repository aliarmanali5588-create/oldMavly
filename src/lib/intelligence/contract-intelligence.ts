/**
 * ═══ CONTRACT INTELLIGENCE — DATABASE SCHEMA AND API SURFACE ═════════════════
 *
 * Two kinds of established contract, one provenance model:
 *
 *   • DATABASE — tables, columns, keys and policies parsed from migration SQL.
 *   • API      — routes, methods and auth requirements derived from route files.
 *
 * ═══⚠️ THE CENTRAL RULE: A FILE IS NOT A DEPLOYMENT ═════════════════════════
 *
 * `supabase/migrations/91_engineering_context.sql` existing in the repository
 * proves exactly one thing: someone wrote that file. It does NOT prove the
 * migration was applied, that the table exists, or that the live schema matches.
 * `AGENTS.md` says migration 86 is not applied while its file is present — that
 * is the whole lesson.
 *
 * Every fact here therefore carries a `provenance`:
 *
 *   repository_file  — parsed from a file in the project. The file exists.
 *   live_database    — read from the running database. NOT available to this
 *                      module, and never claimed.
 *
 * A consumer that needs "is this deployed?" must ask the live database, not this
 * module. `deploymentStatus` is `not_verified` on every fact this module emits,
 * and that is not a limitation to work around — it is the correct answer.
 *
 * ═══⚠️ NO SQL IS EXECUTED, NO DATABASE IS CONTACTED ═════════════════════════
 *
 * Parsing SQL text is safe and deterministic. Connecting is neither, and the
 * brief forbids it outright.
 *
 * Pure: no I/O, no network, no model.
 */

import type { ProjectInventory } from "./project-inventory";

export const CONTRACT_INTELLIGENCE_VERSION = 1 as const;

export const FACT_PROVENANCE = ["repository_file", "live_database", "inferred"] as const;
export type FactProvenance = (typeof FACT_PROVENANCE)[number];

/**
 * ⚠️ `not_verified` IS THE DEFAULT AND THE COMMON CASE. `verified` is only ever
 * set from live-database evidence, which this module cannot obtain.
 */
export const DEPLOYMENT_STATUS = ["not_verified", "verified", "unknown"] as const;
export type DeploymentStatus = (typeof DEPLOYMENT_STATUS)[number];

/* ═══════════════════════════════════════════════════════════════════════════
 * DATABASE SCHEMA
 * ═══════════════════════════════════════════════════════════════════════════ */

export interface SchemaColumn {
  name: string;
  type: string;
  nullable: boolean;
  /** True when the column declares a default. The default expression is not kept. */
  hasDefault: boolean;
  primaryKey: boolean;
}

export interface SchemaTable {
  schema: string;
  name: string;
  columns: SchemaColumn[];
  /** Foreign keys as `column → target_table.target_column`. */
  foreignKeys: string[];
  /** Migration file the table was first seen in. */
  sourceFile: string;
  provenance: FactProvenance;
  deploymentStatus: DeploymentStatus;
  /** True when the table was created with `if not exists`, which hides a re-run. */
  idempotent: boolean;
}

export interface SchemaPolicy {
  table: string;
  name: string;
  /** `select`, `insert`, `update`, `delete`, `all`, or the raw command. */
  command: string;
  sourceFile: string;
  provenance: FactProvenance;
}

export interface SchemaFunction {
  name: string;
  /** `security definer` matters for authorization reasoning. */
  securityDefiner: boolean;
  sourceFile: string;
  provenance: FactProvenance;
}

export interface DatabaseSchemaSnapshot {
  schemaVersion: typeof CONTRACT_INTELLIGENCE_VERSION;
  projectId: string;
  inventoryVersion: string;
  tables: SchemaTable[];
  policies: SchemaPolicy[];
  functions: SchemaFunction[];
  /** Migration files parsed, in filename order. */
  migrationFiles: string[];
  /**
   * ⚠️ ALWAYS `not_verified`. The schema described here is what the FILES say,
   * which is a desired state, not a deployed one.
   */
  deploymentStatus: DeploymentStatus;
  notes: string[];
}

const CREATE_TABLE = /create\s+table\s+(?:if\s+not\s+exists\s+)?(?:([a-z_][a-z0-9_]*)\.)?([a-z_][a-z0-9_]*)\s*\(/gi;
const CREATE_POLICY = /create\s+policy\s+"?([a-z0-9_]+)"?\s+on\s+(?:([a-z_][a-z0-9_]*)\.)?([a-z_][a-z0-9_]*)\s+for\s+([a-z]+)/gi;
const CREATE_FUNCTION = /create\s+(?:or\s+replace\s+)?function\s+(?:([a-z_][a-z0-9_]*)\.)?([a-z_][a-z0-9_]*)\s*\(/gi;
const SECURITY_DEFINER = /security\s+definer/i;

/**
 * Parse the column block of a `create table` statement.
 *
 * ⚠️ IT STOPS AT THE MATCHING CLOSE PAREN, counting depth. A naive "read until
 * the first `)`" breaks on `check (x in ('a','b'))` and would silently truncate
 * the column list — producing a schema that looks complete and is not.
 */
function parseColumnBlock(sql: string, openIndex: number): { body: string; endIndex: number } {
  let depth = 0;
  for (let index = openIndex; index < sql.length; index += 1) {
    const char = sql[index];
    if (char === "(") depth += 1;
    else if (char === ")") {
      depth -= 1;
      if (depth === 0) return { body: sql.slice(openIndex + 1, index), endIndex: index };
    }
  }
  return { body: sql.slice(openIndex + 1), endIndex: sql.length };
}

function splitTopLevel(body: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  for (const char of body) {
    if (char === "(") depth += 1;
    if (char === ")") depth -= 1;
    if (char === "," && depth === 0) {
      parts.push(current.trim());
      current = "";
      continue;
    }
    current += char;
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

const COLUMN_NAME = /^"?([a-z_][a-z0-9_]*)"?\s+([a-z][a-z0-9_ ]*?)(?=\s|$)/i;

function parseColumns(body: string): { columns: SchemaColumn[]; foreignKeys: string[] } {
  const columns: SchemaColumn[] = [];
  const foreignKeys: string[] = [];

  for (const part of splitTopLevel(body)) {
    const lowered = part.toLowerCase();

    // Table-level constraints are not columns.
    if (/^(constraint|primary\s+key|unique|foreign\s+key|check|exclude)\b/.test(lowered)) {
      const fk = /foreign\s+key\s*\(\s*"?([a-z0-9_]+)"?\s*\)\s*references\s+(?:([a-z_][a-z0-9_]*)\.)?([a-z_][a-z0-9_]*)/i.exec(part);
      if (fk) foreignKeys.push(`${fk[1]} → ${fk[3]}`);
      continue;
    }

    const match = COLUMN_NAME.exec(part);
    if (!match) continue;
    const name = match[1]!;
    const type = match[2]!.trim().toLowerCase();

    const inlineFk = /references\s+(?:([a-z_][a-z0-9_]*)\.)?([a-z_][a-z0-9_]*)/i.exec(part);
    if (inlineFk) foreignKeys.push(`${name} → ${inlineFk[2]}`);

    columns.push({
      name,
      type,
      nullable: !/not\s+null/i.test(part),
      hasDefault: /\bdefault\b/i.test(part),
      primaryKey: /primary\s+key/i.test(part),
    });
  }

  return { columns, foreignKeys };
}

export interface SchemaInput {
  inventory: ProjectInventory;
  files: readonly { path: string; content: string }[];
}

/**
 * Build the schema snapshot from migration files.
 *
 * ⚠️ MIGRATIONS ARE PARSED IN FILENAME ORDER, and a later `create table` for the
 * same name REPLACES the earlier one. That mirrors what applying them in order
 * would do, so the snapshot describes the schema the files intend — not the
 * union of every version ever written.
 */
export function buildSchemaSnapshot(input: SchemaInput): DatabaseSchemaSnapshot {
  const notes: string[] = [];
  const contentByPath = new Map(input.files.map((file) => [file.path, file.content]));

  const migrationFiles = input.inventory.files
    .filter((file) => file.role === "migration")
    .map((file) => file.path)
    .sort();

  const tables = new Map<string, SchemaTable>();
  const policies: SchemaPolicy[] = [];
  const functions: SchemaFunction[] = [];

  for (const path of migrationFiles) {
    const sql = contentByPath.get(path);
    if (sql === undefined) {
      notes.push(`migration_unreadable=${path}`);
      continue;
    }

    CREATE_TABLE.lastIndex = 0;
    let tableMatch: RegExpExecArray | null;
    while ((tableMatch = CREATE_TABLE.exec(sql)) !== null) {
      const schema = tableMatch[1] ?? "public";
      const name = tableMatch[2]!;
      const openIndex = tableMatch.index + tableMatch[0].length - 1;
      const { body } = parseColumnBlock(sql, openIndex);
      const { columns, foreignKeys } = parseColumns(body);
      const key = `${schema}.${name}`;

      tables.set(key, {
        schema,
        name,
        columns,
        foreignKeys,
        sourceFile: path,
        provenance: "repository_file",
        /**
         * ⚠️ NEVER `verified`. The file describes an intended table. Whether it
         * exists in any database is a live-database question this module cannot
         * answer, and pretending otherwise is the exact error `AGENTS.md` warns
         * about for migration 86.
         */
        deploymentStatus: "not_verified",
        idempotent: /create\s+table\s+if\s+not\s+exists/i.test(tableMatch[0]),
      });
    }

    CREATE_POLICY.lastIndex = 0;
    let policyMatch: RegExpExecArray | null;
    while ((policyMatch = CREATE_POLICY.exec(sql)) !== null) {
      policies.push({
        table: policyMatch[3]!,
        name: policyMatch[1]!,
        command: policyMatch[4]!.toLowerCase(),
        sourceFile: path,
        provenance: "repository_file",
      });
    }

    CREATE_FUNCTION.lastIndex = 0;
    let functionMatch: RegExpExecArray | null;
    while ((functionMatch = CREATE_FUNCTION.exec(sql)) !== null) {
      const name = functionMatch[2]!;
      /**
       * `security definer` is looked for in the statement that follows the
       * signature, which is where PostgreSQL requires it. A 400-character window
       * is enough for a normal declaration and short enough not to pick up the
       * next function's clause.
       */
      const window = sql.slice(functionMatch.index, functionMatch.index + 400);
      functions.push({
        name,
        securityDefiner: SECURITY_DEFINER.test(window),
        sourceFile: path,
        provenance: "repository_file",
      });
    }
  }

  if (migrationFiles.length === 0) notes.push("no_migration_files");
  notes.push("schema_deployment_status=not_verified");

  const rlsTables = new Set(
    policies.filter((policy) => policy.command !== "all" || true).map((policy) => policy.table),
  );
  for (const table of tables.values()) {
    if (!rlsTables.has(table.name)) notes.push(`table_without_policy=${table.name}`);
  }

  return {
    schemaVersion: CONTRACT_INTELLIGENCE_VERSION,
    projectId: input.inventory.projectId,
    inventoryVersion: input.inventory.inventoryVersion,
    tables: [...tables.values()].sort((a, b) => a.name.localeCompare(b.name)),
    policies,
    functions: functions.sort((a, b) => a.name.localeCompare(b.name)),
    migrationFiles,
    deploymentStatus: "not_verified",
    notes: [...new Set(notes)].sort(),
  };
}

export function tableByName(snapshot: DatabaseSchemaSnapshot, name: string): SchemaTable | null {
  return snapshot.tables.find((table) => table.name === name) ?? null;
}

/* ═══════════════════════════════════════════════════════════════════════════
 * API CONTRACTS
 * ═══════════════════════════════════════════════════════════════════════════ */

export interface ApiContract {
  /** The URL path the route serves, e.g. `/api/projects/[projectId]/runs`. */
  path: string;
  /** Source file that defines it. */
  sourceFile: string;
  /** HTTP methods the file exports. Empty when none could be detected. */
  methods: string[];
  /** True when the file references an auth check. */
  requiresAuth: boolean;
  /** True when a dynamic segment means the path is a family, not one endpoint. */
  dynamic: boolean;
  provenance: FactProvenance;
  /** `derived` — read from implementation, not from a published spec. */
  contractKind: "implementation_derived" | "documented";
  notes: string[];
}

const HTTP_METHOD_EXPORT =
  /export\s+(?:async\s+)?(?:function|const)\s+(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/g;

/**
 * Derive the URL path from a route file.
 *
 * ⚠️ ROUTE GROUPS ARE DROPPED AND PRIVATE FOLDERS ARE NOT ROUTES. `(app)` is
 * organisational and contributes nothing to the URL; `_components` is excluded by
 * Next itself. Getting this wrong would invent endpoints that 404.
 */
export function routePathFromFile(filePath: string): string | null {
  const normalized = filePath.replace(/\\/g, "/");
  const segments = normalized.split("/").filter(Boolean);

  const appIndex = segments.lastIndexOf("app");
  const pagesIndex = segments.lastIndexOf("pages");

  const baseIndex = appIndex !== -1 ? appIndex : pagesIndex;
  if (baseIndex === -1) return null;

  const rest = segments.slice(baseIndex + 1);
  if (rest.length === 0) return null;

  const fileName = rest[rest.length - 1]!;
  const directories = rest.slice(0, -1);

  const isAppRoute = fileName === "route.ts" || fileName === "route.js" ||
    fileName === "route.tsx" || fileName === "route.jsx";
  const isPagesApi = pagesIndex !== -1 && baseIndex === pagesIndex;

  if (!isAppRoute && !isPagesApi) return null;

  const urlSegments: string[] = [];
  for (const segment of directories) {
    if (segment.startsWith("(") && segment.endsWith(")")) continue; // route group
    if (segment.startsWith("_")) continue;                          // private folder
    if (segment.startsWith("@")) continue;                          // parallel slot
    urlSegments.push(segment);
  }

  if (isPagesApi) {
    const name = fileName.replace(/\.[cm]?[jt]sx?$/, "");
    if (name !== "index") urlSegments.push(name);
    return `/api/${urlSegments.join("/")}`.replace(/\/$/, "");
  }

  return `/${urlSegments.join("/")}` || "/";
}

const AUTH_HINTS = /(getUser|getSession|requireUser|requireAuth|authorize|current_user_is_admin|auth\.uid|createServerClient|withAuth)/;

export function buildApiContracts(input: SchemaInput): ApiContract[] {
  const contentByPath = new Map(input.files.map((file) => [file.path, file.content]));
  const contracts: ApiContract[] = [];

  for (const file of input.inventory.files) {
    if (file.role !== "route") continue;
    const path = routePathFromFile(file.path);
    if (!path) continue;

    const content = contentByPath.get(file.path) ?? "";
    const methods: string[] = [];
    HTTP_METHOD_EXPORT.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = HTTP_METHOD_EXPORT.exec(content)) !== null) {
      if (!methods.includes(match[1]!)) methods.push(match[1]!);
    }

    const notes: string[] = [];
    if (methods.length === 0) notes.push("no_exported_method_detected");

    contracts.push({
      path,
      sourceFile: file.path,
      methods,
      requiresAuth: AUTH_HINTS.test(content),
      dynamic: path.includes("["),
      provenance: "repository_file",
      /**
       * ⚠️ `implementation_derived`, NOT `documented`. Nobody published this
       * contract; it was read out of code. An agent must not treat it as a
       * promise the project made.
       */
      contractKind: "implementation_derived",
      notes,
    });
  }

  return contracts.sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * Two route files claiming the same path with the same method.
 *
 * ⚠️ THIS IS A REAL CONFLICT, not a style issue: only one handler can serve a
 * request, so the other is dead code that an agent might edit believing it is
 * live.
 */
export function conflictingContracts(contracts: readonly ApiContract[]): {
  path: string;
  method: string;
  sources: string[];
}[] {
  const seen = new Map<string, string[]>();
  for (const contract of contracts) {
    for (const method of contract.methods) {
      const key = `${method} ${contract.path}`;
      const list = seen.get(key) ?? [];
      list.push(contract.sourceFile);
      seen.set(key, list);
    }
  }

  const conflicts: { path: string; method: string; sources: string[] }[] = [];
  for (const [key, sources] of seen) {
    if (sources.length < 2) continue;
    const [method, path] = key.split(" ");
    conflicts.push({ path: path!, method: method!, sources: sources.sort() });
  }
  return conflicts;
}
