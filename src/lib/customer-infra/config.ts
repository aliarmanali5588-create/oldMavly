/**
 * ═══ CUSTOMER INFRASTRUCTURE CONFIGURATION (SERVER-ONLY) ════════════════════
 *
 * Parses every prerequisite for Railway customer databases, customer workers,
 * the dedicated customer queue and durable database backups.
 *
 * ⚠️ FAIL CLOSED AND SAY WHY. A half-configured feature never starts a provider
 * operation; it returns an actionable problem code that the admin surface and
 * the API both report verbatim.
 * ⚠️ SECRETS ARE READ, NEVER RETURNED. `readCustomerInfraConfig()` exposes key
 * BYTES only to the crypto module and to provider calls; no route returns it.
 */

export const CUSTOMER_INFRA_ENCRYPTION_KEY_ENV = "MAVLY_CUSTOMER_INFRA_ENCRYPTION_KEY";
export const CUSTOMER_INFRA_ENCRYPTION_KEY_VERSION_ENV =
  "MAVLY_CUSTOMER_INFRA_ENCRYPTION_KEY_VERSION";
export const CUSTOMER_INFRA_ENCRYPTION_PREVIOUS_KEYS_ENV =
  "MAVLY_CUSTOMER_INFRA_ENCRYPTION_PREVIOUS_KEYS";

export const RAILWAY_POSTGRES_ENABLED_ENV = "MAVLY_RAILWAY_POSTGRES_ENABLED";
export const RAILWAY_POSTGRES_REGION_ENV = "MAVLY_RAILWAY_POSTGRES_REGION";
export const RAILWAY_POSTGRES_IMAGE_ENV = "MAVLY_RAILWAY_POSTGRES_IMAGE";
export const RAILWAY_POSTGRES_VOLUME_PATH_ENV = "MAVLY_RAILWAY_POSTGRES_VOLUME_PATH";
export const RAILWAY_POSTGRES_INGRESS_ENV = "MAVLY_RAILWAY_POSTGRES_INGRESS";
export const RAILWAY_POSTGRES_BACKUPS_ENV = "MAVLY_RAILWAY_POSTGRES_BACKUPS";

export const CUSTOMER_BACKUP_BUCKET_ENV = "MAVLY_CUSTOMER_BACKUP_BUCKET";
export const CUSTOMER_BACKUP_RETENTION_DAYS_ENV = "MAVLY_CUSTOMER_BACKUP_RETENTION_DAYS";

export const CUSTOMER_WORKERS_ENABLED_ENV = "MAVLY_CUSTOMER_WORKERS_ENABLED";
export const CUSTOMER_WORKER_HEALTH_TIMEOUT_ENV = "MAVLY_CUSTOMER_WORKER_HEALTH_TIMEOUT_MS";
export const CUSTOMER_QUEUE_CONCURRENCY_ENV = "MAVLY_CUSTOMER_QUEUE_CONCURRENCY";
export const CUSTOMER_DATA_PLANE_INGRESS_ENV = "MAVLY_CUSTOMER_DATA_PLANE_INGRESS";

export type CustomerInfraProblem =
  | "disabled"
  | "missing_encryption_key"
  | "invalid_encryption_key"
  | "invalid_key_version"
  | "missing_railway_access"
  | "missing_region"
  | "invalid_region"
  | "invalid_image"
  | "invalid_volume_path"
  | "invalid_ingress"
  | "ingress_unsupported"
  | "missing_gateway_secret"
  | "missing_backup_bucket"
  | "missing_worker_secret";

export type IngressMode = "private" | "public_proxy";

export interface CustomerInfraConfig {
  /** Railway Postgres provisioning (creates real provider resources). */
  postgres: {
    enabled: boolean;
    problem: CustomerInfraProblem | null;
    region: string | null;
    image: string | null;
    volumePath: string;
    ingressMode: IngressMode;
    requireBackups: boolean;
  };
  /** Envelope encryption for every customer database reference. */
  encryption: {
    ok: boolean;
    problem: CustomerInfraProblem | null;
    keyVersion: number;
    key: Buffer | null;
    previousKeys: ReadonlyMap<number, Buffer>;
  };
  /** Durable private backup storage (Supabase Storage bucket). */
  backups: {
    ok: boolean;
    problem: CustomerInfraProblem | null;
    bucket: string | null;
    retentionDays: number;
  };
  /** Customer workers + the dedicated customer queue. */
  workers: {
    enabled: boolean;
    healthTimeoutMs: number;
    queueConcurrency: number;
  };
  /** How the platform runtime is allowed to reach a customer database. */
  dataPlane: {
    ingressMode: IngressMode;
    /**
     * ⚠️ TRUE MEANS THE PLATFORM RUNTIME MAY NOT OPEN A PRIVATE HOST. A
     * `*.railway.internal` name only resolves inside that Railway project; a
     * Vercel function cannot use it, so the gateway refuses instead of hanging.
     */
    privateHostsUnreachable: boolean;
  };
}

const ENABLED_VALUES = new Set(["1", "true", "yes", "on"]);

const ALLOWED_REGIONS = new Set([
  "us-east4",
  "us-east-1",
  "us-east-2",
  "us-west-1",
  "us-west-2",
  "europe-west4",
  "eu-west-1",
  "eu-central-1",
  "asia-southeast1",
  "ap-southeast-1",
  "ap-southeast-2",
  "ap-northeast-1",
]);

/**
 * A PostgreSQL image must be a pinned public image reference with an explicit
 * tag. `latest` is refused: a floating tag would let a redeploy change the
 * database engine underneath a customer.
 */
export function postgresImageRejectionReason(image: string): string | null {
  const value = image.trim();
  if (!value) return "A Railway PostgreSQL image is required.";
  if (value.length > 200) return "The PostgreSQL image reference is too long.";
  if (/\s/.test(value)) return "The PostgreSQL image reference must not contain whitespace.";
  if (!/^[a-z0-9][a-z0-9._/-]*:[A-Za-z0-9._-]+$/.test(value)) {
    return "Use a pinned `image:tag` reference for the PostgreSQL service.";
  }
  if (/:(latest|stable|main)$/i.test(value)) {
    return "The PostgreSQL image tag must be explicit; `latest` is not allowed.";
  }
  if (!/(^|\/)postgres(:|$)/i.test(value)) {
    return "The configured image is not a PostgreSQL runtime image.";
  }
  return null;
}

function parseKey(value: string | undefined): Buffer | null {
  const trimmed = (value ?? "").trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  const key = Buffer.from(trimmed, "base64");
  return key.length === 32 ? key : null;
}

function parsePreviousKeys(raw: string | undefined): Map<number, Buffer> {
  const keys = new Map<number, Buffer>();
  for (const entry of (raw ?? "").split(",")) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const separator = trimmed.indexOf(":");
    if (separator <= 0) continue;
    const version = Number(trimmed.slice(0, separator));
    const key = parseKey(trimmed.slice(separator + 1));
    if (!Number.isInteger(version) || version < 1 || !key) continue;
    keys.set(version, key);
  }
  return keys;
}

function boundedInt(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const parsed = Number((raw ?? "").trim());
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function ingressFrom(raw: string | undefined): IngressMode | null {
  const value = (raw ?? "").trim().toLowerCase();
  if (!value) return null;
  if (value === "private" || value === "private_network") return "private";
  if (value === "public" || value === "public_proxy") return "public_proxy";
  return null;
}

export function readCustomerInfraConfig(
  env: NodeJS.ProcessEnv = process.env,
): CustomerInfraConfig {
  // ── Encryption ────────────────────────────────────────────────────────────
  const keyVersion = boundedInt(env[CUSTOMER_INFRA_ENCRYPTION_KEY_VERSION_ENV], 1, 1, 999);
  const key = parseKey(env[CUSTOMER_INFRA_ENCRYPTION_KEY_ENV]);
  const previousKeys = parsePreviousKeys(env[CUSTOMER_INFRA_ENCRYPTION_PREVIOUS_KEYS_ENV]);
  const encryptionProblem: CustomerInfraProblem | null = !key
    ? env[CUSTOMER_INFRA_ENCRYPTION_KEY_ENV]
      ? "invalid_encryption_key"
      : "missing_encryption_key"
    : null;

  // ── Railway PostgreSQL ────────────────────────────────────────────────────
  const postgresEnabled = ENABLED_VALUES.has(
    (env[RAILWAY_POSTGRES_ENABLED_ENV] ?? "").trim().toLowerCase(),
  );
  const region = (env[RAILWAY_POSTGRES_REGION_ENV] ?? "").trim() || null;
  const image = (env[RAILWAY_POSTGRES_IMAGE_ENV] ?? "").trim() || null;
  const volumePath =
    (env[RAILWAY_POSTGRES_VOLUME_PATH_ENV] ?? "").trim() || "/var/lib/postgresql/data";
  const ingressRaw = (env[RAILWAY_POSTGRES_INGRESS_ENV] ?? "").trim();
  const ingressMode = ingressFrom(ingressRaw);
  const requireBackups = ENABLED_VALUES.has(
    (env[RAILWAY_POSTGRES_BACKUPS_ENV] ?? "").trim().toLowerCase(),
  );

  let postgresProblem: CustomerInfraProblem | null = null;
  if (!postgresEnabled) postgresProblem = "disabled";
  else if (!region) postgresProblem = "missing_region";
  else if (!ALLOWED_REGIONS.has(region)) postgresProblem = "invalid_region";
  else if (!image) postgresProblem = "invalid_image";
  else if (postgresImageRejectionReason(image)) postgresProblem = "invalid_image";
  else if (!volumePath.startsWith("/") || /\s/.test(volumePath) || volumePath.length > 200) {
    postgresProblem = "invalid_volume_path";
  } else if (ingressRaw && !ingressMode) postgresProblem = "invalid_ingress";
  else if (encryptionProblem) postgresProblem = encryptionProblem;

  // ── Backups ───────────────────────────────────────────────────────────────
  const bucket = (env[CUSTOMER_BACKUP_BUCKET_ENV] ?? "").trim() || null;
  const backupProblem: CustomerInfraProblem | null = bucket
    ? /^[a-z0-9][a-z0-9-]{1,62}$/.test(bucket)
      ? null
      : "missing_backup_bucket"
    : "missing_backup_bucket";

  // ── Data plane ────────────────────────────────────────────────────────────
  const dataPlaneIngress =
    ingressFrom(env[CUSTOMER_DATA_PLANE_INGRESS_ENV]) ?? ingressMode ?? "private";

  return {
    postgres: {
      enabled: postgresEnabled,
      problem: postgresProblem,
      region,
      image,
      volumePath,
      ingressMode: ingressMode ?? "private",
      requireBackups,
    },
    encryption: {
      ok: encryptionProblem === null,
      problem: encryptionProblem,
      keyVersion,
      key,
      previousKeys,
    },
    backups: {
      ok: backupProblem === null,
      problem: backupProblem,
      bucket,
      retentionDays: boundedInt(env[CUSTOMER_BACKUP_RETENTION_DAYS_ENV], 14, 1, 365),
    },
    workers: {
      enabled: ENABLED_VALUES.has(
        (env[CUSTOMER_WORKERS_ENABLED_ENV] ?? "").trim().toLowerCase(),
      ),
      healthTimeoutMs: boundedInt(env[CUSTOMER_WORKER_HEALTH_TIMEOUT_ENV], 8_000, 1_000, 30_000),
      queueConcurrency: boundedInt(env[CUSTOMER_QUEUE_CONCURRENCY_ENV], 1, 1, 8),
    },
    dataPlane: {
      ingressMode: dataPlaneIngress,
      privateHostsUnreachable: dataPlaneIngress === "private",
    },
  };
}

/** Operator-facing explanation for one problem code. Never includes a value. */
export function customerInfraProblemMessage(problem: CustomerInfraProblem): string {
  switch (problem) {
    case "missing_encryption_key":
      return `Customer infrastructure is not configured: add ${CUSTOMER_INFRA_ENCRYPTION_KEY_ENV} (32 random bytes, base64-encoded).`;
    case "invalid_encryption_key":
      return `${CUSTOMER_INFRA_ENCRYPTION_KEY_ENV} is not 32 base64-encoded bytes; no customer credential can be stored.`;
    case "invalid_key_version":
      return `${CUSTOMER_INFRA_ENCRYPTION_KEY_VERSION_ENV} must be a positive integer.`;
    case "missing_railway_access":
      return "Railway provisioning requires RAILWAY_API_TOKEN, RAILWAY_WORKSPACE_ID and an explicit MAVLY_RAILWAY_PROJECTS cohort.";
    case "missing_region":
      return `Set ${RAILWAY_POSTGRES_REGION_ENV} to a Railway region id.`;
    case "invalid_region":
      return `${RAILWAY_POSTGRES_REGION_ENV} is not an allowed Railway region for customer databases.`;
    case "invalid_image":
      return `${RAILWAY_POSTGRES_IMAGE_ENV} must be a pinned PostgreSQL image reference, for example postgres:16.4-alpine.`;
    case "invalid_volume_path":
      return `${RAILWAY_POSTGRES_VOLUME_PATH_ENV} must be an absolute container path.`;
    case "invalid_ingress":
      return `${RAILWAY_POSTGRES_INGRESS_ENV} must be "private" or "public_proxy".`;
    case "ingress_unsupported":
      return "The requested customer database ingress mode is not enabled for this deployment.";
    case "missing_gateway_secret":
      return "The customer data gateway requires MAVLY_MANAGED_BACKENDS_RPC_SECRET so its database RPCs can be proof-gated.";
    case "missing_backup_bucket":
      return `Backups require ${CUSTOMER_BACKUP_BUCKET_ENV} pointing at a private Storage bucket.`;
    case "missing_worker_secret":
      return "Customer workers require a worker proof secret before a worker can be authenticated.";
    case "disabled":
    default:
      return "Customer infrastructure is disabled on this deployment.";
  }
}
