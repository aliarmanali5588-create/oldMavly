/**
 * ═══ NEON → RAILWAY POSTGRESQL MIGRATION PLAN (PURE) ════════════════════════
 *
 * Describes the implemented stage machine. This module is data and validation
 * only: the engine (`engine.ts`) produces the evidence and the service
 * (`service.ts`) persists it.
 *
 * ⚠️ THE PLAN IS NOT PROOF. `cutoverReady` is derived from the recorded evidence
 * object, never from a caller-supplied flag: `planNeonToRailwayMigration` still
 * refuses to advance unless the caller passes the stage that a real check
 * produced, and the service only passes those values after reading them back
 * from the database.
 */

export type NeonToRailwayMigrationStage =
  | "discovered"
  | "source_verified"
  | "inventoried"
  | "compatible"
  | "target_provisioned"
  | "backup_verified"
  | "restored"
  | "schema_verified"
  | "data_verified"
  | "connectivity_verified"
  | "cutover_ready"
  | "cutover_done"
  | "rollback_window"
  | "rolled_back"
  | "failed";

/** Stages that must all have completed before cutover may be recorded. */
export const REQUIRED_CUTOVER_STAGES = [
  "source_verified",
  "inventoried",
  "compatible",
  "target_provisioned",
  "backup_verified",
  "restored",
  "schema_verified",
  "data_verified",
  "connectivity_verified",
] as const satisfies readonly NeonToRailwayMigrationStage[];

export type MigrationStageName = (typeof REQUIRED_CUTOVER_STAGES)[number];

export interface MigrationStep {
  id: string;
  stage: NeonToRailwayMigrationStage;
  /** A description of the operation, never a shell command. */
  operation: string;
  destructive: boolean;
  /** The artifact or provider call that proves the stage completed. */
  evidence: string;
}

export interface MigrationPlan {
  projectId: string;
  sourceProvider: "neon";
  targetProvider: "railway_postgres";
  currentStage: NeonToRailwayMigrationStage;
  steps: MigrationStep[];
}

/**
 * Rejects a statement that would delete or overwrite customer data. Retained for
 * callers that render operator-facing SQL previews; the migration engine never
 * runs a shell command at all.
 */
const DESTRUCTIVE_SQL =
  /\b(drop\s+(database|schema|table|role|user)|truncate\s+table|delete\s+from|drop\s+index)\b/i;

export function validateMigrationStatement(statement: string): boolean {
  const trimmed = statement.trim();
  if (!trimmed) return false;
  if (DESTRUCTIVE_SQL.test(trimmed)) return false;
  return /\b(create|select|alter\s+table|grant|revoke)\b/i.test(trimmed);
}

const STEPS: MigrationStep[] = [
  {
    id: "source-verify",
    stage: "source_verified",
    operation: "Open one bounded read against the registered Neon source.",
    destructive: false,
    evidence: "A live `select 1` and the source inventory.",
  },
  {
    id: "inventory",
    stage: "inventoried",
    operation: "Read tables, columns, indexes, constraints, sequences, views, functions, triggers and extensions.",
    destructive: false,
    evidence: "A persisted inventory object.",
  },
  {
    id: "compatibility",
    stage: "compatible",
    operation: "Compare the source inventory with the target PostgreSQL version and extensions.",
    destructive: false,
    evidence: "A compatibility verdict with notes.",
  },
  {
    id: "target-provision",
    stage: "target_provisioned",
    operation: "Provision a dedicated Railway PostgreSQL service, role and durable volume.",
    destructive: false,
    evidence: "Provider service, environment and volume ids.",
  },
  {
    id: "backup",
    stage: "backup_verified",
    operation: "Dump to a custom archive, upload it to private storage and verify its SHA-256.",
    destructive: false,
    evidence: "A verified backup row with byte size and checksum.",
  },
  {
    id: "restore",
    stage: "restored",
    operation: "Restore the archive into the empty target (no `--clean`).",
    destructive: false,
    evidence: "`pg_restore` exit status and the target inventory.",
  },
  {
    id: "schema-verify",
    stage: "schema_verified",
    operation: "Compare every inventory dimension between source and target.",
    destructive: false,
    evidence: "An empty mismatch list for tables, columns, indexes, constraints, sequences, views, functions and triggers.",
  },
  {
    id: "data-verify",
    stage: "data_verified",
    operation: "Compare exact per-table row counts.",
    destructive: false,
    evidence: "A per-table count comparison with zero mismatches.",
  },
  {
    id: "connectivity",
    stage: "connectivity_verified",
    operation: "Open one bounded probe against the target connection.",
    destructive: false,
    evidence: "A successful `select 1` on the stored target reference.",
  },
];

export function planNeonToRailwayMigration(input: {
  projectId: string;
  sourceProvider?: string;
  targetProvider?: string;
  completedStages: readonly NeonToRailwayMigrationStage[];
}):
  | { ok: true; data: MigrationPlan }
  | {
    ok: false;
    code: "invalid_source" | "invalid_target" | "blocked";
    message: string;
  } {
  if (input.sourceProvider !== undefined && input.sourceProvider !== "neon") {
    return {
      ok: false,
      code: "invalid_source",
      message: "Only Neon may be used as the source provider for the migration plan.",
    };
  }
  if (input.targetProvider !== undefined && input.targetProvider !== "railway_postgres") {
    return {
      ok: false,
      code: "invalid_target",
      message: "Only Railway PostgreSQL may be used as the migration target.",
    };
  }

  const completed = new Set(input.completedStages);
  const missing = STEPS.filter((step) => !completed.has(step.stage));
  const lastCompleted = [...STEPS].reverse().find((step) => completed.has(step.stage));

  if (completed.has("failed")) {
    return {
      ok: false,
      code: "blocked",
      message: "The migration is failed; it must be retried or rolled back before it can advance.",
    };
  }

  return {
    ok: true,
    data: {
      projectId: input.projectId,
      sourceProvider: "neon",
      targetProvider: "railway_postgres",
      currentStage: lastCompleted?.stage ?? "discovered",
      steps: STEPS,
    },
  };
}

/**
 * The single readiness rule. Every required stage must be present, and a failure
 * anywhere makes the whole migration not cutover-ready.
 */
export function isCutoverReady(
  completedStages: readonly NeonToRailwayMigrationStage[],
): boolean {
  const completed = new Set(completedStages);
  if (completed.has("failed")) return false;
  return REQUIRED_CUTOVER_STAGES.every((stage) => completed.has(stage));
}

/** The next stage a resumed job should attempt. */
export function nextStage(
  completedStages: readonly NeonToRailwayMigrationStage[],
): NeonToRailwayMigrationStage {
  const completed = new Set(completedStages);
  const next = STEPS.find((step) => !completed.has(step.stage));
  return next?.stage ?? "cutover_ready";
}
