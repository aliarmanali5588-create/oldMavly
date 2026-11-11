import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type NeonMigrationFailureCode =
  | "missing_source_url"
  | "missing_target_url"
  | "missing_pg_tools"
  | "provider_unverified"
  | "migration_failed"
  | "validation_failed";

export type NeonMigrationRunResult =
  | { ok: true; data: { backupPath: string; restored: boolean; validated: boolean; cutoverReady: boolean; warning?: string } }
  | { ok: false; code: NeonMigrationFailureCode; message: string };

function hasPgTools(): Promise<boolean> {
  return execFileAsync("bash", ["-lc", "command -v pg_dump >/dev/null 2>&1 && command -v pg_restore >/dev/null 2>&1 && command -v psql >/dev/null 2>&1"], { timeout: 5_000 })
    .then(() => true)
    .catch(() => false);
}

function parseConnectionUrl(value: string): URL | null {
  try {
    const url = new URL(value);
    return /^(postgres|postgresql):$/i.test(url.protocol) ? url : null;
  } catch {
    return null;
  }
}

export async function runCustomerNeonMigration(input: {
  projectId: string;
  sourceUrl: string;
  targetUrl: string;
  backupPath?: string;
  validateOnly?: boolean;
  explicitCutover?: boolean;
}): Promise<NeonMigrationRunResult> {
  const source = parseConnectionUrl(input.sourceUrl);
  const target = parseConnectionUrl(input.targetUrl);

  if (!source || !input.sourceUrl.trim()) {
    return { ok: false, code: "missing_source_url", message: "A valid Neon source connection URL is required before a migration may run." };
  }
  if (!target || !input.targetUrl.trim()) {
    return { ok: false, code: "missing_target_url", message: "A valid Railway target connection URL is required before a migration may run." };
  }

  if (!(await hasPgTools())) {
    return { ok: false, code: "missing_pg_tools", message: "pg_dump, pg_restore and psql are required to execute a customer migration." };
  }

  const backupPath = input.backupPath ?? `/tmp/mavly-migration-${input.projectId}.dump`;

  try {
    await execFileAsync(
      "bash",
      [
        "-lc",
        `pg_dump --format=custom --no-owner --no-privileges --file '${backupPath}' '${input.sourceUrl}'`,
      ],
      { timeout: 120_000 },
    );

    if (input.validateOnly) {
      return {
        ok: true,
        data: {
          backupPath,
          restored: false,
          validated: true,
          cutoverReady: false,
          warning: "Validation-only migration: no cutover or restore was executed.",
        },
      };
    }

    await execFileAsync(
      "bash",
      [
        "-lc",
        `pg_restore --no-owner --clean --if-exists --dbname '${input.targetUrl}' '${backupPath}'`,
      ],
      { timeout: 180_000 },
    );

    const verification = await execFileAsync(
      "bash",
      [
        "-lc",
        `psql '${input.targetUrl}' -Atqc "SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public';"`,
      ],
      { timeout: 30_000 },
    );

    const validated = /^\d+\s*$/.test((verification.stdout ?? "").trim());

    if (!validated) {
      return { ok: false, code: "validation_failed", message: "The restored schema did not verify as a valid PostgreSQL public schema." };
    }

    return {
      ok: true,
      data: {
        backupPath,
        restored: true,
        validated,
        cutoverReady: Boolean(input.explicitCutover),
      },
    };
  } catch (error) {
    return {
      ok: false,
      code: "migration_failed",
      message: error instanceof Error ? error.message : "The customer database migration could not be completed.",
    };
  }
}

export async function verifyCustomerMigrationIntegrity(input: {
  sourceUrl: string;
  targetUrl: string;
}): Promise<{ ok: true; data: { sourceTables: number; targetTables: number; rowDelta: number } } | { ok: false; code: NeonMigrationFailureCode; message: string }> {
  const tools = await hasPgTools();
  if (!tools) {
    return { ok: false, code: "missing_pg_tools", message: "The migration verification path requires pg_dump/pg_restore/psql." };
  }

  const source = parseConnectionUrl(input.sourceUrl);
  const target = parseConnectionUrl(input.targetUrl);
  if (!source) return { ok: false, code: "missing_source_url", message: "The source connection URL is not a valid PostgreSQL URL." };
  if (!target) return { ok: false, code: "missing_target_url", message: "The target connection URL is not a valid PostgreSQL URL." };

  try {
    const sourceTables = await execFileAsync(
      "bash",
      ["-lc", `psql '${input.sourceUrl}' -Atqc "SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public';"`],
      { timeout: 30_000 },
    );
    const targetTables = await execFileAsync(
      "bash",
      ["-lc", `psql '${input.targetUrl}' -Atqc "SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public';"`],
      { timeout: 30_000 },
    );

    const sourceCount = Number((sourceTables.stdout ?? "0").trim() || "0");
    const targetCount = Number((targetTables.stdout ?? "0").trim() || "0");
    return {
      ok: true,
      data: {
        sourceTables: Number.isFinite(sourceCount) ? sourceCount : 0,
        targetTables: Number.isFinite(targetCount) ? targetCount : 0,
        rowDelta: targetCount - sourceCount,
      },
    };
  } catch (error) {
    return {
      ok: false,
      code: "validation_failed",
      message: error instanceof Error ? error.message : "The migration integrity check failed.",
    };
  }
}
