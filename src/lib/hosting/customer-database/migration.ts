export type NeonToRailwayMigrationPhase =
  | "discovered"
  | "backup_verified"
  | "target_provisioned"
  | "restored"
  | "validated"
  | "cutover_ready"
  | "cutover_done"
  | "rollback_window"
  | "decommissioned"
  | "failed";

export interface MigrationStep {
  id: string;
  phase: NeonToRailwayMigrationPhase;
  statement: string;
  destructive: boolean;
  requiresValidation: boolean;
}

export interface MigrationPlan {
  projectId: string;
  sourceProvider: "neon";
  targetProvider: "railway";
  currentPhase: NeonToRailwayMigrationPhase;
  steps: MigrationStep[];
}

const DESTRUCTIVE_SQL = /\b(drop\s+(database|schema|table|role|user)|truncate\s+table|delete\s+from|alter\s+table\s+.*\s+drop|drop\s+index)\b/i;

export function validateMigrationStatement(statement: string): boolean {
  const trimmed = statement.trim();
  if (!trimmed) return false;
  if (DESTRUCTIVE_SQL.test(trimmed)) return false;
  return /\b(create|backup|restore|select|insert|update|alter\s+table|grant|revoke|validate|verify)\b/i.test(trimmed);
}

export function planNeonToRailwayMigration(input: {
  projectId: string;
  sourceProvider?: string;
  targetProvider?: string;
  backupVerified: boolean;
  targetProvisioned: boolean;
  restored: boolean;
  validated: boolean;
  cutoverReady: boolean;
  cutoverDone: boolean;
}): { ok: true; data: MigrationPlan } | { ok: false; code: "invalid_source" | "invalid_target" | "blocked"; message: string } {
  if (input.sourceProvider !== undefined && input.sourceProvider !== "neon") {
    return { ok: false, code: "invalid_source", message: "Only Neon may be used as the source provider for the migration plan." };
  }
  if (input.targetProvider !== undefined && input.targetProvider !== "railway") {
    return { ok: false, code: "invalid_target", message: "Only Railway may be used as the target provider for the migration plan." };
  }

  if (!input.backupVerified) {
    return { ok: false, code: "blocked", message: "A verified backup is required before cutover is allowed." };
  }

  const steps: MigrationStep[] = [
    {
      id: "backup-verify",
      phase: "backup_verified",
      statement: "pg_dump --format=custom --no-owner --no-privileges --file=/tmp/backup.dump <source-db>",
      destructive: false,
      requiresValidation: true,
    },
    {
      id: "target-provision",
      phase: "target_provisioned",
      statement: "Create a dedicated Railway PostgreSQL service and per-project role without superuser privileges.",
      destructive: false,
      requiresValidation: true,
    },
    {
      id: "restore",
      phase: "restored",
      statement: "pg_restore --no-owner --role=<customer-role> --dbname=<target-db> /tmp/backup.dump",
      destructive: false,
      requiresValidation: true,
    },
    {
      id: "validate",
      phase: "validated",
      statement: "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = 'public';",
      destructive: false,
      requiresValidation: true,
    },
    {
      id: "cutover",
      phase: "cutover_done",
      statement: "Swap the application DATABASE_URL to the Railway target and run a read/write health check.",
      destructive: false,
      requiresValidation: true,
    },
  ];

  for (const step of steps) {
    if (!validateMigrationStatement(step.statement)) {
      return {
        ok: false,
        code: "blocked",
        message: `The migration step ${step.id} is not safe for a customer database cutover.`,
      };
    }
  }

  const currentPhase: NeonToRailwayMigrationPhase = input.cutoverDone
    ? "cutover_done"
    : input.cutoverReady
      ? "cutover_ready"
      : input.validated
        ? "validated"
        : input.restored
          ? "restored"
          : input.targetProvisioned
            ? "target_provisioned"
            : "backup_verified";

  return {
    ok: true,
    data: {
      projectId: input.projectId,
      sourceProvider: "neon",
      targetProvider: "railway",
      currentPhase,
      steps,
    },
  };
}
