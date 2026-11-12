/**
 * ═══ CUSTOMER DATABASE MIGRATION ENGINE ═════════════════════════════════════
 *
 * A Neon → Railway PostgreSQL migration is only declared ready when every stage
 * produced real evidence from the databases themselves:
 *
 *   inventory → compatibility → target-empty → dump → upload → restore →
 *   schema compare → per-table row counts → connectivity → cutover readiness
 *
 * ⚠️ NO CALLER-SUPPLIED BOOLEAN DECIDES SUCCESS. `cutoverReady` is derived from
 * the evidence object this module produces, and every stage is required.
 * ⚠️ NO DESTRUCTIVE RESTORE. The target must be empty; a populated target is
 * refused rather than cleaned.
 * ⚠️ NOTHING HERE RUNS ON A MAVLY REQUEST THREAD WITHOUT PG TOOLS. A Vercel
 * function has no `pg_dump`, so the stage reports `tool_missing` and the durable
 * job is parked — it is never reported as migrated.
 */

import type { PgToolFailureCode, PgToolResult } from "./exec";
import { dumpDatabase, queryDatabase, restoreDatabase, describeConnection } from "./exec";

export type MigrationEngineFailureCode =
  | PgToolFailureCode
  | "target_not_empty"
  | "source_unreachable"
  | "target_unreachable"
  | "incompatible"
  | "schema_mismatch"
  | "data_mismatch"
  | "connectivity_failed";

export type MigrationEngineResult<T> =
  | { ok: true; data: T }
  | { ok: false; code: MigrationEngineFailureCode; message: string };

const MAX_INVENTORY_LIST = 5_000;
const MAX_ROW_COUNT_TABLES = 60;
const ROW_COUNT_TIMEOUT_MS = 20_000;
const TOTAL_ROW_COUNT_BUDGET_MS = 180_000;

function toolFailure(error: { code: PgToolFailureCode; message: string }): {
  ok: false;
  code: MigrationEngineFailureCode;
  message: string;
} {
  return { ok: false, code: error.code, message: error.message };
}

async function list(
  connectionUrl: string,
  sql: string,
  timeoutMs = 60_000,
): Promise<MigrationEngineResult<string[]>> {
  const result = await queryDatabase({ connectionUrl, sql, timeoutMs });
  if (result.ok === false) return toolFailure(result);
  if (result.data.rows.length > MAX_INVENTORY_LIST) {
    return {
      ok: false,
      code: "incompatible",
      message: "The database has more public objects than this migration engine supports.",
    };
  }
  return { ok: true, data: result.data.rows };
}

export interface DatabaseInventory {
  serverVersion: string | null;
  tables: string[];
  columns: string[];
  indexes: string[];
  constraints: string[];
  sequences: string[];
  extensions: string[];
  views: string[];
  functions: string[];
  triggers: string[];
  tableCount: number;
}

/**
 * Read the object inventory. The arrays are sorted strings so two databases can
 * be compared exactly without a full schema-diff engine.
 */
export async function inventoryDatabase(
  connectionUrl: string,
): Promise<MigrationEngineResult<DatabaseInventory>> {
  const version = await queryDatabase({
    connectionUrl,
    sql: "show server_version",
    timeoutMs: 15_000,
  });
  if (version.ok === false) {
    return {
      ok: false,
      code: version.code === "tool_missing" ? "tool_missing" : "source_unreachable",
      message: version.message,
    };
  }

  const tables = await list(
    connectionUrl,
    "select table_name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE' order by 1",
  );
  if (tables.ok === false) return tables;

  const columns = await list(
    connectionUrl,
    "select table_name || '.' || column_name || ':' || data_type || ':' || is_nullable from information_schema.columns where table_schema = 'public' order by 1",
  );
  if (columns.ok === false) return columns;

  const indexes = await list(
    connectionUrl,
    "select indexname from pg_indexes where schemaname = 'public' order by 1",
  );
  if (indexes.ok === false) return indexes;

  const constraints = await list(
    connectionUrl,
    "select conrelid::regclass::text || '.' || conname || ':' || contype from pg_constraint where connamespace = 'public'::regnamespace order by 1",
  );
  if (constraints.ok === false) return constraints;

  const sequences = await list(
    connectionUrl,
    "select sequence_name from information_schema.sequences where sequence_schema = 'public' order by 1",
  );
  if (sequences.ok === false) return sequences;

  const extensions = await list(
    connectionUrl,
    "select extname || ':' || extversion from pg_extension order by 1",
  );
  if (extensions.ok === false) return extensions;

  const views = await list(
    connectionUrl,
    "select table_name from information_schema.views where table_schema = 'public' order by 1",
  );
  if (views.ok === false) return views;

  const functions = await list(
    connectionUrl,
    "select routine_name from information_schema.routines where routine_schema = 'public' order by 1",
  );
  if (functions.ok === false) return functions;

  const triggers = await list(
    connectionUrl,
    "select trigger_name from information_schema.triggers where trigger_schema = 'public' order by 1",
  );
  if (triggers.ok === false) return triggers;

  return {
    ok: true,
    data: {
      serverVersion: version.data.rows[0] ?? null,
      tables: tables.data,
      columns: columns.data,
      indexes: indexes.data,
      constraints: constraints.data,
      sequences: sequences.data,
      extensions: extensions.data,
      views: views.data,
      functions: functions.data,
      triggers: triggers.data,
      tableCount: tables.data.length,
    },
  };
}

/**
 * Compatibility is a bounded, honest check: the target must be PostgreSQL 14+
 * and must already provide every extension the source uses. Extensions that
 * require superuser are reported as a blocker rather than silently skipped.
 */
export function assessCompatibility(
  source: DatabaseInventory,
  target: DatabaseInventory,
): MigrationEngineResult<{ compatible: true; notes: string[] }> {
  const notes: string[] = [];
  const targetMajor = Number((target.serverVersion ?? "0").split(".")[0]);
  const sourceMajor = Number((source.serverVersion ?? "0").split(".")[0]);

  if (!Number.isFinite(targetMajor) || targetMajor < 14) {
    return {
      ok: false,
      code: "incompatible",
      message: `The target PostgreSQL version (${target.serverVersion ?? "unknown"}) is older than the supported 14+.`,
    };
  }
  if (Number.isFinite(sourceMajor) && sourceMajor > targetMajor) {
    return {
      ok: false,
      code: "incompatible",
      message: `The source PostgreSQL ${source.serverVersion} is newer than the target ${target.serverVersion}.`,
    };
  }

  const targetExtensions = new Set(
    target.extensions.map((entry) => entry.split(":")[0]),
  );
  const missing = source.extensions
    .map((entry) => entry.split(":")[0])
    .filter((name) => name !== "plpgsql" && !targetExtensions.has(name));
  if (missing.length > 0) {
    return {
      ok: false,
      code: "incompatible",
      message: `The target is missing required extension(s): ${missing.slice(0, 5).join(", ")}.`,
    };
  }

  if (source.tables.length === 0) {
    notes.push("The source has no public base tables; only roles and settings would migrate.");
  }
  return { ok: true, data: { compatible: true, notes } };
}

/** A migration target must be a fresh, empty database. */
export async function assertTargetIsEmpty(
  targetUrl: string,
): Promise<MigrationEngineResult<{ empty: true }>> {
  const count = await queryDatabase({
    connectionUrl: targetUrl,
    sql: "select count(*) from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE'",
    timeoutMs: 15_000,
  });
  if (count.ok === false) {
    return {
      ok: false,
      code: count.code === "tool_missing" ? "tool_missing" : "target_unreachable",
      message: count.message,
    };
  }
  const value = Number((count.data.rows[0] ?? "0").trim() || "0");
  if (!Number.isFinite(value)) {
    return { ok: false, code: "target_unreachable", message: "The target could not be inspected." };
  }
  if (value > 0) {
    return {
      ok: false,
      code: "target_not_empty",
      message:
        "The target database already contains public tables. Mavly never overwrites an existing customer database; provision a fresh target instead.",
    };
  }
  return { ok: true, data: { empty: true } };
}

export interface SchemaVerification {
  tableMismatch: string[];
  columnMismatch: string[];
  indexMismatch: string[];
  constraintMismatch: string[];
  sequenceMismatch: string[];
  viewMismatch: string[];
  functionMismatch: string[];
  triggerMismatch: string[];
  ok: boolean;
}

function diff(source: string[], target: string[]): string[] {
  const targetSet = new Set(target);
  return source.filter((entry) => !targetSet.has(entry));
}

/**
 * Compare every inventory dimension the engine collected. Sequences are
 * compared by name only: a restored sequence's current value legitimately
 * differs until the application next writes.
 */
export async function verifySchema(
  input: { sourceUrl: string; targetUrl: string },
): Promise<MigrationEngineResult<SchemaVerification>> {
  const source = await inventoryDatabase(input.sourceUrl);
  if (source.ok === false) {
    return {
      ...source,
      code: source.code === "source_unreachable" ? "source_unreachable" : source.code,
    };
  }
  const target = await inventoryDatabase(input.targetUrl);
  if (target.ok === false) {
    return {
      ...target,
      code: target.code === "source_unreachable" ? "target_unreachable" : target.code,
    };
  }

  const verification: SchemaVerification = {
    tableMismatch: diff(source.data.tables, target.data.tables),
    columnMismatch: diff(source.data.columns, target.data.columns),
    indexMismatch: diff(source.data.indexes, target.data.indexes),
    constraintMismatch: diff(source.data.constraints, target.data.constraints),
    sequenceMismatch: diff(source.data.sequences, target.data.sequences),
    viewMismatch: diff(source.data.views, target.data.views),
    functionMismatch: diff(source.data.functions, target.data.functions),
    triggerMismatch: diff(source.data.triggers, target.data.triggers),
    ok: false,
  };
  verification.ok =
    verification.tableMismatch.length === 0 &&
    verification.columnMismatch.length === 0 &&
    verification.indexMismatch.length === 0 &&
    verification.constraintMismatch.length === 0 &&
    verification.sequenceMismatch.length === 0 &&
    verification.viewMismatch.length === 0 &&
    verification.functionMismatch.length === 0 &&
    verification.triggerMismatch.length === 0;

  return { ok: true, data: verification };
}

export interface TableRowCount {
  table: string;
  sourceRows: number | null;
  targetRows: number | null;
  matched: boolean;
}

export interface DataVerification {
  tables: TableRowCount[];
  comparedTables: number;
  mismatchedTables: number;
  truncated: boolean;
  ok: boolean;
}

/**
 * Exact per-table `count(*)` comparison. Bounded: at most 60 tables and a total
 * time budget, so a table list that was tampered with cannot run unbounded work.
 */
export async function verifyData(
  input: { sourceUrl: string; targetUrl: string; tables?: string[] },
): Promise<MigrationEngineResult<DataVerification>> {
  const sourceInventory = await inventoryDatabase(input.sourceUrl);
  if (sourceInventory.ok === false) return sourceInventory;

  const tableNames = (input.tables ?? sourceInventory.data.tables)
    .filter((name) => /^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(name))
    .slice(0, MAX_ROW_COUNT_TABLES);
  const truncated = sourceInventory.data.tables.length > tableNames.length;

  const startedAt = Date.now();
  const tables: TableRowCount[] = [];

  for (const table of tableNames) {
    if (Date.now() - startedAt > TOTAL_ROW_COUNT_BUDGET_MS) {
      return {
        ok: false,
        code: "timeout",
        message: "Row-count verification exceeded its total budget; the migration is not cutover-ready.",
      };
    }
    const sql = `select count(*) from "${table}"`;
    const sourceCount = await queryDatabase({
      connectionUrl: input.sourceUrl,
      sql,
      timeoutMs: ROW_COUNT_TIMEOUT_MS,
    });
    if (sourceCount.ok === false) return toolFailure(sourceCount);
    const targetCount = await queryDatabase({
      connectionUrl: input.targetUrl,
      sql,
      timeoutMs: ROW_COUNT_TIMEOUT_MS,
    });
    if (targetCount.ok === false) {
      return { ...toolFailure(targetCount), code: "data_mismatch" };
    }

    const sourceRows = Number((sourceCount.data.rows[0] ?? "0").trim() || "0");
    const targetRows = Number((targetCount.data.rows[0] ?? "0").trim() || "0");
    tables.push({
      table,
      sourceRows: Number.isFinite(sourceRows) ? sourceRows : null,
      targetRows: Number.isFinite(targetRows) ? targetRows : null,
      matched:
        Number.isFinite(sourceRows) && Number.isFinite(targetRows) && sourceRows === targetRows,
    });
  }

  const mismatchedTables = tables.filter((entry) => !entry.matched).length;
  return {
    ok: true,
    data: {
      tables,
      comparedTables: tables.length,
      mismatchedTables,
      truncated,
      ok: mismatchedTables === 0 && !truncated,
    },
  };
}

export async function verifyConnectivity(
  connectionUrl: string,
): Promise<MigrationEngineResult<{ reachable: true }>> {
  const result = await queryDatabase({
    connectionUrl,
    sql: "select 1",
    timeoutMs: 15_000,
  });
  if (result.ok === false) {
    return {
      ok: false,
      code: result.code === "tool_missing" ? "tool_missing" : "connectivity_failed",
      message: result.message,
    };
  }
  return result.data.rows[0] === "1"
    ? { ok: true, data: { reachable: true } }
    : { ok: false, code: "connectivity_failed", message: "The database did not answer the probe." };
}

// ── Stage composition ───────────────────────────────────────────────────────

export interface MigrationEvidence {
  sourceInventory: DatabaseInventory;
  targetInventory: DatabaseInventory;
  compatibility: { compatible: true; notes: string[] };
  schema: SchemaVerification;
  data: DataVerification;
  connectivity: { source: boolean; target: boolean };
  generatedAt: string;
  cutoverReady: boolean;
}

export type MigrationStageResult<T> = PgToolResult<T>;

/**
 * Execute every non-destructive stage and return the evidence that decides
 * cutover readiness. The caller persists this object, uploads the archive, and
 * only then may record `cutover_ready`.
 */
export async function runMigrationStages(input: {
  sourceUrl: string;
  targetUrl: string;
  archivePath: string;
  onStage?: (stage: "dumped" | "restored" | "verified") => Promise<void>;
}): Promise<MigrationEngineResult<{ evidence: MigrationEvidence; archiveBytes: number }>> {
  const targetEmpty = await assertTargetIsEmpty(input.targetUrl);
  if (targetEmpty.ok === false) return targetEmpty;

  const sourceInventory = await inventoryDatabase(input.sourceUrl);
  if (sourceInventory.ok === false) return sourceInventory;
  const targetInventory = await inventoryDatabase(input.targetUrl);
  if (targetInventory.ok === false) return targetInventory;

  const compatibility = assessCompatibility(sourceInventory.data, targetInventory.data);
  if (compatibility.ok === false) return compatibility;

  const dump = await dumpDatabase({
    connectionUrl: input.sourceUrl,
    outputPath: input.archivePath,
  });
  if (dump.ok === false) return toolFailure(dump);
  await input.onStage?.("dumped");

  const restore = await restoreDatabase({
    connectionUrl: input.targetUrl,
    archivePath: input.archivePath,
  });
  if (restore.ok === false) return toolFailure(restore);
  await input.onStage?.("restored");

  const schema = await verifySchema({
    sourceUrl: input.sourceUrl,
    targetUrl: input.targetUrl,
  });
  if (schema.ok === false) return schema;

  const data = await verifyData({
    sourceUrl: input.sourceUrl,
    targetUrl: input.targetUrl,
  });
  if (data.ok === false) return data;

  const sourceConnectivity = await verifyConnectivity(input.sourceUrl);
  const targetConnectivity = await verifyConnectivity(input.targetUrl);

  const evidence: MigrationEvidence = {
    sourceInventory: sourceInventory.data,
    targetInventory: targetInventory.data,
    compatibility: compatibility.data,
    schema: schema.data,
    data: data.data,
    connectivity: {
      source: sourceConnectivity.ok,
      target: targetConnectivity.ok,
    },
    generatedAt: new Date().toISOString(),
    cutoverReady:
      schema.data.ok &&
      data.data.ok &&
      sourceConnectivity.ok &&
      targetConnectivity.ok,
  };

  await input.onStage?.("verified");

  if (!evidence.cutoverReady) {
    return {
      ok: false,
      code: !schema.data.ok ? "schema_mismatch" : "data_mismatch",
      message: !schema.data.ok
        ? "The restored schema does not match the source."
        : "The restored row counts do not match the source.",
    };
  }

  return { ok: true, data: { evidence, archiveBytes: dump.data.bytes } };
}

/** Secret-free log line for one stage. */
export function describeMigrationTarget(connectionUrl: string): string {
  return describeConnection(connectionUrl);
}
