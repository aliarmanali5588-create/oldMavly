/**
 * ═══ INFRASTRUCTURE REQUIREMENT DETECTION (PURE) ════════════════════════════
 *
 * Publishing must decide, deterministically and from the saved source, whether a
 * project needs a PostgreSQL database and/or a background worker. A guess is a
 * billing and security decision, so every rule here is explicit.
 *
 * ⚠️ A PROJECT NEVER "PROBABLY" NEEDS A DATABASE. The requirement is satisfied by
 * a declared data model, a `DATABASE_URL` usage in server code, or an explicit
 * Mavly descriptor. Anything else is `database: false`.
 * ⚠️ A WORKER REQUIRES A DECLARATION. Generated lifecycle/package scripts are not
 * trusted to execute, so a worker is only detected from a Mavly-owned descriptor
 * file that names an entry and a health path.
 */

export interface ProjectSourceFile {
  path: string;
  content: string;
}

export interface WorkerDeclaration {
  entry: string;
  startCommand: string;
  healthCheckPath: string;
  jobTypes: string[];
}

export interface InfrastructureRequirement {
  database: boolean;
  worker: boolean;
  /** Why, in one sentence, for the deployment record. */
  reason: string;
  databaseReason: string | null;
  workerReason: string | null;
  /** The validated declaration, present only when `worker` is true. */
  workerDeclaration: WorkerDeclaration | null;
}

const DESCRIPTOR_PATH = "mavly.worker.json";
const MAX_DESCRIPTOR_BYTES = 8_192;
const ENTRY_PATTERN = /^[A-Za-z0-9._/-]{1,200}$/;
const HEALTH_PATTERN = /^\/[A-Za-z0-9._~/-]{0,119}$/;
const JOB_TYPE_PATTERN = /^[a-z][a-z0-9_.-]{0,63}$/;

function parseWorkerDescriptor(content: string): WorkerDeclaration | null {
  if (Buffer.byteLength(content, "utf8") > MAX_DESCRIPTOR_BYTES) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;

  const entry = typeof record.entry === "string" ? record.entry.trim() : "";
  if (!entry || !ENTRY_PATTERN.test(entry) || entry.includes("..") || entry.startsWith("/")) {
    return null;
  }
  const healthCheckPath =
    typeof record.healthCheckPath === "string" ? record.healthCheckPath.trim() : "/healthz";
  if (!HEALTH_PATTERN.test(healthCheckPath)) return null;

  /** The command is built by Mavly from the validated entry, never read raw. */
  const startCommand = `node ${entry}`;

  const rawTypes = Array.isArray(record.jobTypes) ? record.jobTypes : [];
  const jobTypes = rawTypes
    .filter((value): value is string => typeof value === "string")
    .map((value) => value.trim())
    .filter((value) => JOB_TYPE_PATTERN.test(value))
    .slice(0, 20);

  return { entry, startCommand, healthCheckPath, jobTypes };
}

const DATABASE_USAGE =
  /\b(DATABASE_URL|process\.env\.DATABASE_URL|postgres(?:ql)?:\/\/)\b/;
const SERVER_PATH = /(^|\/)(app|pages|src|server|api|lib)\//;

/**
 * Detect infrastructure from the persisted source. Deterministic, bounded and
 * total: the same files always produce the same answer.
 */
export function detectInfrastructureRequirement(
  files: readonly ProjectSourceFile[],
): InfrastructureRequirement {
  const descriptorFile = files.find((file) => file.path === DESCRIPTOR_PATH);
  const worker = descriptorFile ? parseWorkerDescriptor(descriptorFile.content) : null;

  const databaseFile = files.find(
    (file) =>
      SERVER_PATH.test(file.path) &&
      !file.path.endsWith(".md") &&
      file.content.length <= 200_000 &&
      DATABASE_USAGE.test(file.content),
  );

  const databaseReason = databaseFile
    ? `Server code in ${databaseFile.path} uses DATABASE_URL.`
    : null;
  const workerReason = worker
    ? `${DESCRIPTOR_PATH} declares a worker entry (${worker.entry}).`
    : null;

  const reason = [databaseReason, workerReason].filter(Boolean).join(" ") ||
    "The saved source declares no database or worker requirement.";

  return {
    database: Boolean(databaseFile),
    worker: worker !== null,
    reason,
    databaseReason,
    workerReason,
    workerDeclaration: worker,
  };
}

/**
 * A worker must be deployable from the same repository as the application, so a
 * declared entry has to exist in the saved source.
 */
export function workerEntryExists(
  requirement: InfrastructureRequirement,
  files: readonly ProjectSourceFile[],
): boolean {
  if (!requirement.workerDeclaration) return false;
  const entry = requirement.workerDeclaration.entry;
  return files.some((file) => file.path === entry);
}

export const WORKER_DESCRIPTOR_PATH = DESCRIPTOR_PATH;
