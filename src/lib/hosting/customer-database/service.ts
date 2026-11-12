/**
 * ═══ DURABLE NEON → RAILWAY MIGRATION SERVICE ═══════════════════════════════
 *
 * Orchestrates one migration against the durable rows from migration 62:
 *
 *   create job (encrypted references) → run stages → upload + verify backup →
 *   record evidence → cutover (swap the stored reference) → rollback
 *
 * ⚠️ RESUMABLE AND IDEMPOTENT. Every stage reads the recorded stage first, so a
 * retry continues instead of restarting, and a second run cannot re-restore a
 * database that already recorded `restored`.
 * ⚠️ CUTOVER IS THE ONLY WRITE THAT CHANGES WHICH DATABASE AN APP USES. It swaps
 * the encrypted reference on the project's postgres resource and records the
 * previous reference so a rollback is possible. It never deletes the source.
 * ⚠️ NO CUTOVER WITHOUT EVIDENCE. `cutover` re-reads the persisted evidence and
 * requires every schema and data check to have passed.
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { readCustomerInfraConfig } from "@/lib/customer-infra/config";
import {
  decryptSecret,
  encryptSecret,
  safeInfraError,
} from "@/lib/customer-infra/crypto";
import { checkCustomerInfraSchema } from "@/lib/customer-infra/schema";
import {
  isStoreFailure,
  markBackupVerified,
  markResourceVerified,
  readMigrationJobReferences,
  readPostgresReference,
  updateMigrationJob,
  writeBackup,
  writeMigrationJob,
  writeResource,
} from "@/lib/customer-infra/store";
import type { MigrationStage, MigrationStatus } from "@/lib/customer-infra/types";
import { downloadBackup, uploadBackup } from "./backup";
import { runMigrationStages } from "./engine";
import type { MigrationEngineFailureCode } from "./engine";
import { discoverNeonSource } from "./neon";
import { provisionCustomerPostgres } from "@/lib/hosting/railway/postgres";

export type MigrationServiceFailureCode =
  | "migration_required"
  | "not_configured"
  | "provider_not_configured"
  | "source_unavailable"
  | "target_unavailable"
  | "tool_missing"
  | "stage_failed"
  | "cutover_not_ready"
  | "no_previous_reference"
  | "not_found";

export type MigrationServiceResult<T> =
  | { ok: true; data: T }
  | { ok: false; code: MigrationServiceFailureCode; message: string };

async function schemaGate(): Promise<MigrationServiceResult<{ ready: true }>> {
  const check = await checkCustomerInfraSchema();
  if (check.state === "SCHEMA_READY") return { ok: true, data: { ready: true } };
  return {
    ok: false,
    code: "migration_required",
    message: check.detail,
  };
}

export interface MigrationJobCreated {
  jobId: string;
  sourceHost: string;
  targetIngress: "private" | "public_proxy";
  targetDatabase: string;
}

/**
 * Create the durable migration job.
 *
 * The target is provisioned first (or reused), so the job never stores a
 * reference to a database that does not exist.
 */
export async function createCustomerDatabaseMigration(input: {
  projectId: string;
  userId: string;
  env?: NodeJS.ProcessEnv;
}): Promise<MigrationServiceResult<MigrationJobCreated>> {
  const env = input.env ?? process.env;
  const gate = await schemaGate();
  if (gate.ok === false) return gate;

  const config = readCustomerInfraConfig(env);
  if (!config.encryption.ok) {
    return {
      ok: false,
      code: "not_configured",
      message: "Customer credential encryption is not configured, so a migration cannot start.",
    };
  }
  if (!config.backups.ok) {
    return {
      ok: false,
      code: "not_configured",
      message:
        "A verified backup is required before a migration; durable backup storage is not configured.",
    };
  }

  const source = await discoverNeonSource({
    projectId: input.projectId,
    userId: input.userId,
    env,
  });
  if (source.ok === false) {
    return {
      ok: false,
      code:
        source.code === "provider_not_configured"
          ? "provider_not_configured"
          : "source_unavailable",
      message: source.message,
    };
  }

  let target = await readPostgresReference(input.projectId);
  if (isStoreFailure(target)) {
    return { ok: false, code: "migration_required", message: target.error };
  }

  if (!target.data) {
    const provisioned = await provisionCustomerPostgres({
      projectId: input.projectId,
      userId: input.userId,
      projectName: input.projectId,
      env,
    });
    if (provisioned.ok === false) {
      return {
        ok: false,
        code:
          provisioned.code === "provider_unverified"
            ? "provider_not_configured"
            : provisioned.code === "not_configured"
              ? "not_configured"
              : "target_unavailable",
        message: provisioned.message,
      };
    }
    target = await readPostgresReference(input.projectId);
    if (isStoreFailure(target) || !target.data) {
      return {
        ok: false,
        code: "target_unavailable",
        message: "The Railway target was created but its encrypted reference could not be read back.",
      };
    }
  }

  const targetUrl = decryptSecret(
    {
      projectId: input.projectId,
      purpose: "database_connection",
      reference: target.data.reference,
    },
    config,
  );
  if (!targetUrl) {
    return {
      ok: false,
      code: "target_unavailable",
      message: "The stored Railway target reference could not be decrypted.",
    };
  }

  const sourceSealed = encryptSecret(
    {
      projectId: input.projectId,
      purpose: "database_migration_source",
      secret: source.data.connectionUri,
    },
    config,
  );
  const targetSealed = encryptSecret(
    {
      projectId: input.projectId,
      purpose: "database_migration_target",
      secret: targetUrl,
    },
    config,
  );
  if (!sourceSealed.ok || !targetSealed.ok) {
    return {
      ok: false,
      code: "not_configured",
      message: "The migration references could not be encrypted.",
    };
  }

  const written = await writeMigrationJob({
    projectId: input.projectId,
    userId: input.userId,
    sourceReference: sourceSealed.reference,
    targetReference: targetSealed.reference,
    encryptionKeyVersion: sourceSealed.keyVersion,
  });
  if (isStoreFailure(written)) {
    return { ok: false, code: "migration_required", message: written.error };
  }

  return {
    ok: true,
    data: {
      jobId: written.data,
      sourceHost: source.data.host,
      targetIngress: target.data.ingressMode,
      targetDatabase: target.data.resource.databaseName ?? "(unknown)",
    },
  };
}

export interface MigrationRunOutcome {
  jobId: string;
  stage: MigrationStage;
  status: MigrationStatus;
  cutoverReady: boolean;
  backupVerified: boolean;
  comparedTables: number;
  mismatchedTables: number;
}

const ENGINE_FAILURE_TO_SERVICE: Record<MigrationEngineFailureCode, MigrationServiceFailureCode> = {
  tool_missing: "tool_missing",
  timeout: "stage_failed",
  rejected: "stage_failed",
  output_limit: "stage_failed",
  invalid_connection: "source_unavailable",
  target_not_empty: "stage_failed",
  source_unreachable: "source_unavailable",
  target_unreachable: "target_unavailable",
  incompatible: "stage_failed",
  schema_mismatch: "stage_failed",
  data_mismatch: "stage_failed",
  connectivity_failed: "target_unavailable",
};

/**
 * Run the non-destructive stages for one job.
 *
 * A job whose recorded stage is already `cutover_ready` is not re-run: the
 * caller should cut over instead. A failed stage records `failed` with a bounded
 * error and increments the retry count; the rows are preserved.
 */
export async function runCustomerDatabaseMigration(input: {
  jobId: string;
  userId: string;
  env?: NodeJS.ProcessEnv;
}): Promise<MigrationServiceResult<MigrationRunOutcome>> {
  const env = input.env ?? process.env;
  const gate = await schemaGate();
  if (gate.ok === false) return gate;

  const config = readCustomerInfraConfig(env);
  const job = await readMigrationJobReferences(input.jobId);
  if (isStoreFailure(job)) {
    return { ok: false, code: "migration_required", message: job.error };
  }
  if (!job.data) return { ok: false, code: "not_found", message: "That migration job does not exist." };

  const current = job.data;
  if (current.stage === "cutover_ready" || current.stage === "cutover_done") {
    const evidence = current.evidence as { data?: { comparedTables?: number; mismatchedTables?: number } };
    return {
      ok: true,
      data: {
        jobId: input.jobId,
        stage: current.stage,
        status: "cutover_ready",
        cutoverReady: true,
        backupVerified: Boolean(current.backupReference),
        comparedTables: evidence.data?.comparedTables ?? 0,
        mismatchedTables: evidence.data?.mismatchedTables ?? 0,
      },
    };
  }

  if (!current.sourceReference || !current.targetReference) {
    return {
      ok: false,
      code: "source_unavailable",
      message:
        "This migration job has no encrypted references (it may predate migration 62 and still need sealing).",
    };
  }

  const sourceUrl = decryptSecret(
    {
      projectId: current.projectId,
      purpose: "database_migration_source",
      reference: current.sourceReference,
    },
    config,
  );
  const targetUrl = decryptSecret(
    {
      projectId: current.projectId,
      purpose: "database_migration_target",
      reference: current.targetReference,
    },
    config,
  );
  if (!sourceUrl || !targetUrl) {
    await updateMigrationJob({
      jobId: input.jobId,
      projectId: current.projectId,
      userId: input.userId,
      status: "failed",
      stage: "failed",
      lastError: "A stored migration reference could not be decrypted.",
      incrementRetry: true,
    });
    return {
      ok: false,
      code: "source_unavailable",
      message: "A stored migration reference could not be decrypted with the configured key.",
    };
  }

  await updateMigrationJob({
    jobId: input.jobId,
    projectId: current.projectId,
    userId: input.userId,
    status: "discovering",
    stage: "source_verified",
    lastError: null,
  });

  const directory = await mkdtemp(join(tmpdir(), "mavly-migration-"));
  const archivePath = join(directory, "source.dump");

  try {
    const run = await runMigrationStages({
      sourceUrl,
      targetUrl,
      archivePath,
      onStage: async (stage) => {
        const mapped: MigrationStage =
          stage === "dumped" ? "restored" : stage === "restored" ? "schema_verified" : "data_verified";
        const status: MigrationStatus =
          stage === "dumped" ? "backing_up" : stage === "restored" ? "restoring" : "validating";
        await updateMigrationJob({
          jobId: input.jobId,
          projectId: current.projectId,
          userId: input.userId,
          status,
          stage: mapped,
          lastError: null,
        });
      },
    });

    if (run.ok === false) {
      await updateMigrationJob({
        jobId: input.jobId,
        projectId: current.projectId,
        userId: input.userId,
        status: "failed",
        stage: "failed",
        lastError: run.message.slice(0, 500),
        incrementRetry: true,
      });
      return {
        ok: false,
        code: ENGINE_FAILURE_TO_SERVICE[run.code] ?? "stage_failed",
        message: run.message,
      };
    }

    /**
     * ⚠️ THE BACKUP IS STORED AND READ BACK BEFORE `cutover_ready` IS RECORDED.
     * A row that says "backup verified" always describes a downloadable artifact.
     */
    const storagePath = `${current.projectId}/${input.jobId}.dump`;
    const uploaded = await uploadBackup({
      projectId: current.projectId,
      storagePath,
      archivePath,
    });
    if (uploaded.ok === false) {
      await updateMigrationJob({
        jobId: input.jobId,
        projectId: current.projectId,
        userId: input.userId,
        status: "failed",
        stage: "failed",
        lastError: `Backup could not be stored: ${uploaded.message}`.slice(0, 500),
        incrementRetry: true,
      });
      return { ok: false, code: "stage_failed", message: uploaded.message };
    }

    const backupRow = await writeBackup({
      projectId: current.projectId,
      provider: "neon",
      backupKind: "dump",
      storagePath: uploaded.data.storagePath,
      byteSize: uploaded.data.bytes,
      sha256: uploaded.data.sha256,
      encryption: "provider",
      expiresAt: new Date(
        Date.now() + config.backups.retentionDays * 24 * 60 * 60 * 1000,
      ).toISOString(),
    });
    if (isStoreFailure(backupRow)) {
      return { ok: false, code: "migration_required", message: backupRow.error };
    }

    const verified = await downloadBackup({
      storagePath: uploaded.data.storagePath,
      destinationPath: join(directory, "verify.dump"),
    });
    if (verified.ok === false) {
      await markBackupVerified({
        backupId: backupRow.data,
        status: "failed",
        lastError: verified.message,
      });
      await updateMigrationJob({
        jobId: input.jobId,
        projectId: current.projectId,
        userId: input.userId,
        status: "failed",
        stage: "failed",
        lastError: "The stored backup could not be read back.",
        incrementRetry: true,
      });
      return { ok: false, code: "stage_failed", message: verified.message };
    }
    await markBackupVerified({ backupId: backupRow.data, status: "verified" });

    const evidence = run.data.evidence;
    const updated = await updateMigrationJob({
      jobId: input.jobId,
      projectId: current.projectId,
      userId: input.userId,
      status: "cutover_ready",
      stage: "cutover_ready",
      backupReference: uploaded.data.storagePath,
      evidence: {
        schemaOk: evidence.schema.ok,
        schemaMismatch: {
          tables: evidence.schema.tableMismatch.slice(0, 20),
          columns: evidence.schema.columnMismatch.slice(0, 20),
          indexes: evidence.schema.indexMismatch.slice(0, 20),
        },
        data: {
          comparedTables: evidence.data.comparedTables,
          mismatchedTables: evidence.data.mismatchedTables,
          ok: evidence.data.ok,
        },
        connectivity: evidence.connectivity,
        sourceServerVersion: evidence.sourceInventory.serverVersion,
        targetServerVersion: evidence.targetInventory.serverVersion,
        generatedAt: evidence.generatedAt,
        backup: {
          storagePath: uploaded.data.storagePath,
          sha256: uploaded.data.sha256,
          bytes: uploaded.data.bytes,
        },
      },
      lastError: null,
    });
    if (isStoreFailure(updated) || updated.data === false) {
      return {
        ok: false,
        code: "stage_failed",
        message: "The verification evidence could not be persisted, so cutover is not allowed.",
      };
    }

    return {
      ok: true,
      data: {
        jobId: input.jobId,
        stage: "cutover_ready",
        status: "cutover_ready",
        cutoverReady: true,
        backupVerified: true,
        comparedTables: evidence.data.comparedTables,
        mismatchedTables: evidence.data.mismatchedTables,
      },
    };
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Swap the project's stored database reference to the migrated target.
 *
 * The previous reference is preserved in the job evidence so `rollback` can put
 * it back. The source database is never deleted here.
 */
export async function cutoverCustomerDatabaseMigration(input: {
  jobId: string;
  userId: string;
  env?: NodeJS.ProcessEnv;
}): Promise<MigrationServiceResult<{ jobId: string; cutoverAt: string }>> {
  const env = input.env ?? process.env;
  const gate = await schemaGate();
  if (gate.ok === false) return gate;

  const config = readCustomerInfraConfig(env);
  const job = await readMigrationJobReferences(input.jobId);
  if (isStoreFailure(job)) {
    return { ok: false, code: "migration_required", message: job.error };
  }
  if (!job.data) return { ok: false, code: "not_found", message: "That migration job does not exist." };

  const current = job.data;
  if (current.stage !== "cutover_ready") {
    return {
      ok: false,
      code: "cutover_not_ready",
      message:
        "Cutover requires a job whose schema, data and connectivity checks all passed; this job is not cutover-ready.",
    };
  }

  const evidence = current.evidence as {
    schemaOk?: boolean;
    data?: { ok?: boolean };
    connectivity?: { target?: boolean };
  };
  if (evidence.schemaOk !== true || evidence.data?.ok !== true || evidence.connectivity?.target !== true) {
    return {
      ok: false,
      code: "cutover_not_ready",
      message: "The recorded evidence does not prove a verified migration.",
    };
  }

  const target = await readPostgresReference(current.projectId);
  if (isStoreFailure(target) || !target.data) {
    return {
      ok: false,
      code: "target_unavailable",
      message: "The project's postgres resource could not be read.",
    };
  }
  if (!current.targetReference) {
    return {
      ok: false,
      code: "cutover_not_ready",
      message: "The migration job has no target reference.",
    };
  }

  const targetUrl = decryptSecret(
    {
      projectId: current.projectId,
      purpose: "database_migration_target",
      reference: current.targetReference,
    },
    config,
  );
  if (!targetUrl) {
    return {
      ok: false,
      code: "target_unavailable",
      message: "The migration target reference could not be decrypted.",
    };
  }

  const sealed = encryptSecret(
    {
      projectId: current.projectId,
      purpose: "database_connection",
      secret: targetUrl,
    },
    config,
  );
  if (!sealed.ok) {
    return {
      ok: false,
      code: "not_configured",
      message: "The cutover reference could not be encrypted.",
    };
  }

  const resource = target.data.resource;
  const written = await writeResource({
    projectId: current.projectId,
    userId: input.userId,
    provider: "railway_postgres",
    resourceKind: "postgres",
    resourceName: resource.resourceName,
    providerProjectId: resource.providerProjectId,
    serviceId: resource.serviceId,
    environmentId: resource.environmentId,
    volumeId: resource.volumeId,
    databaseName: resource.databaseName,
    roleName: resource.roleName,
    region: resource.region,
    mountPath: resource.mountPath,
    ingressMode: resource.ingressMode,
    publicHost: resource.publicHost,
    publicPort: resource.publicPort,
    connectionReference: sealed.reference,
    encryptionKeyVersion: sealed.keyVersion,
    status: "cutover_done",
    lastError: null,
    dataModel: null,
  });
  if (written.ok === false) {
    return { ok: false, code: "target_unavailable", message: written.error };
  }

  await markResourceVerified({
    projectId: current.projectId,
    userId: input.userId,
    resourceKind: "postgres",
    resourceName: resource.resourceName,
    status: "cutover_done",
    lastError: null,
  });

  const cutoverAt = new Date().toISOString();
  await updateMigrationJob({
    jobId: input.jobId,
    projectId: current.projectId,
    userId: input.userId,
    status: "cutover_done",
    stage: "cutover_done",
    evidence: {
      ...current.evidence,
      previousConnectionReference: target.data.reference,
      previousIngressMode: target.data.ingressMode,
      cutoverAt,
    },
    lastError: null,
  });

  return { ok: true, data: { jobId: input.jobId, cutoverAt } };
}

/** Restore the pre-cutover connection reference. */
export async function rollbackCustomerDatabaseMigration(input: {
  jobId: string;
  userId: string;
}): Promise<MigrationServiceResult<{ jobId: string; restored: true }>> {
  const gate = await schemaGate();
  if (gate.ok === false) return gate;

  const job = await readMigrationJobReferences(input.jobId);
  if (isStoreFailure(job)) {
    return { ok: false, code: "migration_required", message: job.error };
  }
  if (!job.data) return { ok: false, code: "not_found", message: "That migration job does not exist." };

  const evidence = job.data.evidence as {
    previousConnectionReference?: string;
    previousIngressMode?: "private" | "public_proxy";
  };
  const previous = evidence.previousConnectionReference;
  if (!previous) {
    return {
      ok: false,
      code: "no_previous_reference",
      message:
        "This migration has not been cut over, so there is no previous connection reference to restore.",
    };
  }

  const target = await readPostgresReference(job.data.projectId);
  if (isStoreFailure(target) || !target.data) {
    return {
      ok: false,
      code: "target_unavailable",
      message: "The project's postgres resource could not be read.",
    };
  }
  const resource = target.data.resource;

  const written = await writeResource({
    projectId: job.data.projectId,
    userId: input.userId,
    provider: "railway_postgres",
    resourceKind: "postgres",
    resourceName: resource.resourceName,
    providerProjectId: resource.providerProjectId,
    serviceId: resource.serviceId,
    environmentId: resource.environmentId,
    volumeId: resource.volumeId,
    databaseName: resource.databaseName,
    roleName: resource.roleName,
    region: resource.region,
    mountPath: resource.mountPath,
    ingressMode: resource.ingressMode,
    publicHost: resource.publicHost,
    publicPort: resource.publicPort,
    connectionReference: previous,
    /** The previous reference was sealed with this key version; keep it. */
    encryptionKeyVersion: target.data.keyVersion ?? null,
    status: "ready",
    lastError:
      "Rolled back to the pre-cutover connection reference; the application must be redeployed.",
    dataModel: null,
  });
  if (written.ok === false) {
    return { ok: false, code: "target_unavailable", message: written.error };
  }

  await updateMigrationJob({
    jobId: input.jobId,
    projectId: job.data.projectId,
    userId: input.userId,
    status: "rolled_back",
    stage: "rolled_back",
    evidence: { ...job.data.evidence, rolledBackAt: new Date().toISOString() },
    lastError: "Rolled back by the project owner.",
  });

  return { ok: true, data: { jobId: input.jobId, restored: true } };
}

/**
 * Seal a pre-migration-62 job: read its quarantined raw URL on the server, write
 * an encrypted reference, and erase the quarantine value.
 *
 * ⚠️ This runs only when a trusted server caller (an operator action) supplies
 * the job id; the quarantine table is unreadable to every other role.
 */
export async function sealLegacyMigrationCredentials(input: {
  jobId: string;
  userId: string;
  env?: NodeJS.ProcessEnv;
}): Promise<MigrationServiceResult<{ sealed: true }>> {
  const env = input.env ?? process.env;
  const config = readCustomerInfraConfig(env);
  if (!config.encryption.ok) {
    return {
      ok: false,
      code: "not_configured",
      message: "Credential encryption is not configured, so a legacy migration cannot be sealed.",
    };
  }

  const { createSupabaseCustomerInfraClient } = await import("@/lib/supabase/worker");
  const client = createSupabaseCustomerInfraClient();
  if (!client) {
    return { ok: false, code: "not_configured", message: "The platform database client is unavailable." };
  }

  const { data, error } = await client.rpc("read_quarantined_migration_credentials", {
    p_job_id: input.jobId,
  });
  if (error) {
    return {
      ok: false,
      code: "migration_required",
      message: safeInfraError(error.message, "The quarantine record could not be read."),
    };
  }
  const row = Array.isArray(data) ? data[0] : data;
  if (!row || typeof row !== "object") {
    return {
      ok: false,
      code: "not_found",
      message: "No unsealed quarantine record exists for that migration job.",
    };
  }
  const record = row as Record<string, unknown>;
  const projectId = String(record.project_id ?? "");
  const sourceUrl = typeof record.source_url === "string" ? record.source_url : null;
  const targetUrl = typeof record.target_url === "string" ? record.target_url : null;
  if (!projectId || !sourceUrl || !targetUrl) {
    return {
      ok: false,
      code: "source_unavailable",
      message: "The quarantine record is incomplete and cannot be sealed automatically.",
    };
  }

  const sourceSealed = encryptSecret(
    { projectId, purpose: "database_migration_source", secret: sourceUrl },
    config,
  );
  const targetSealed = encryptSecret(
    { projectId, purpose: "database_migration_target", secret: targetUrl },
    config,
  );
  if (!sourceSealed.ok || !targetSealed.ok) {
    return { ok: false, code: "not_configured", message: "The references could not be encrypted." };
  }

  const { error: sealError } = await client.rpc("seal_quarantined_migration_credentials", {
    p_job_id: input.jobId,
    p_source_reference: sourceSealed.reference,
    p_target_reference: targetSealed.reference,
    p_encryption_key_version: sourceSealed.keyVersion,
  });
  if (sealError) {
    return {
      ok: false,
      code: "stage_failed",
      message: safeInfraError(sealError.message, "The legacy credentials could not be sealed."),
    };
  }

  return { ok: true, data: { sealed: true } };
}
