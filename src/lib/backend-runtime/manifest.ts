/**
 * ═══ mavly.runtime.json — VERSIONED RUNTIME MANIFEST (PURE) ═════════════════
 *
 * The manifest is how generation tells the runtime what it built. It is NOT an
 * execution escape hatch:
 *   · only schemaVersion 1 and frameworks Mavly already deploys are accepted;
 *   · `buildCommand`/`startCommand` are validated against the fixed commands of
 *     the code-authored runtime profile, so a manifest can restate them but
 *     never replace them;
 *   · `port` is fixed at 3000 and `healthCheckPath` is a bounded local path;
 *   · cron jobs are endpoint-only declarations (no shell), and static profiles
 *     may not declare cron or webhooks at all;
 *   · unknown keys are refused so a typo is not silently ignored.
 *
 * A missing file derives a conservative manifest from the same profile the
 * deployment will use. Existing projects therefore keep working unchanged.
 */

import type { AgentFile } from "@/lib/ai/agent";
import { planCustomerRuntime, type CustomerRuntimeProfile } from "@/lib/hosting/customer-hosting/profile";
import { isValidTimeZone, parseCronExpression } from "./cron";
import {
  DEFAULT_RUNTIME_LIMITS,
  type RuntimeCronDeclaration,
  type RuntimeFramework,
  type RuntimeManifest,
  type RuntimeWebhookDeclaration,
} from "./types";

export const RUNTIME_MANIFEST_PATH = "mavly.runtime.json";
const MAX_MANIFEST_BYTES = 32 * 1024;
const MAX_HEALTH_PATH = 200;

const ALLOWED_KEYS = new Set([
  "schemaVersion", "framework", "runtime", "runtimeVersion", "buildCommand",
  "startCommand", "healthCheckPath", "port", "cronJobs", "webhooks",
]);

const ALLOWED_CRON_KEYS = new Set(["id", "schedule", "timezone", "endpoint", "enabled"]);
const ALLOWED_WEBHOOK_KEYS = new Set(["id", "path", "enabled"]);

export type RuntimeManifestResult =
  | {
      ok: true;
      manifest: RuntimeManifest;
      plan: { profile: CustomerRuntimeProfile; buildCommand: string; startCommand: string };
      source: "declared" | "derived";
    }
  | { ok: false; code: "RUNTIME_MANIFEST_INVALID" | "RUNTIME_MANIFEST_UNSUPPORTED"; error: string };

function invalid(error: string): RuntimeManifestResult {
  return { ok: false, code: "RUNTIME_MANIFEST_INVALID", error };
}

function unsupported(error: string): RuntimeManifestResult {
  return { ok: false, code: "RUNTIME_MANIFEST_UNSUPPORTED", error };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isSafeEndpoint(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 300 &&
    /^\/api\/[A-Za-z0-9/_-]*[A-Za-z0-9_-]$/.test(value) &&
    !value.includes("..") &&
    !value.includes("//") &&
    !value.includes("?") &&
    !value.includes("#")
  );
}

function isSafeHealthPath(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (value.length === 0 || value.length > MAX_HEALTH_PATH) return false;
  if (!value.startsWith("/")) return false;
  if (value.includes("..") || value.includes("//") || value.includes("?") || value.includes("#")) return false;
  return value === "/" || value === "/api/health" || /^\/api\/health\/[A-Za-z0-9/_-]+$/.test(value);
}

function parseCronJobs(value: unknown): RuntimeCronDeclaration[] | string {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return "cronJobs must be an array.";
  if (value.length > DEFAULT_RUNTIME_LIMITS.maxCronJobsPerProject) {
    return `cronJobs exceeds the ${DEFAULT_RUNTIME_LIMITS.maxCronJobsPerProject} job limit.`;
  }
  const seen = new Set<string>();
  const jobs: RuntimeCronDeclaration[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) return "Each cron job must be an object.";
    for (const key of Object.keys(entry)) {
      if (!ALLOWED_CRON_KEYS.has(key)) return `Unsupported cron job field: ${key}.`;
    }
    const id = entry.id;
    if (typeof id !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(id)) {
      return "Cron job id must be lowercase letters, digits and hyphens (max 64).";
    }
    if (seen.has(id)) return `Duplicate cron job id: ${id}.`;
    seen.add(id);

    const schedule = entry.schedule;
    if (typeof schedule !== "string") return `Cron job ${id} is missing a schedule.`;
    const parsed = parseCronExpression(schedule);
    if ("error" in parsed) return `Cron job ${id}: ${parsed.error}`;

    const timezone = entry.timezone;
    if (typeof timezone !== "string" || !isValidTimeZone(timezone)) {
      return `Cron job ${id} has an invalid IANA timezone.`;
    }
    if (!isSafeEndpoint(entry.endpoint)) {
      return `Cron job ${id} endpoint must be a safe local /api/... path.`;
    }
    if (entry.enabled !== undefined && typeof entry.enabled !== "boolean") {
      return `Cron job ${id} enabled must be boolean.`;
    }
    jobs.push({
      id,
      schedule,
      timezone,
      endpoint: entry.endpoint,
      enabled: entry.enabled !== false,
    });
  }
  return jobs;
}

function parseWebhooks(value: unknown): RuntimeWebhookDeclaration[] | string {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return "webhooks must be an array.";
  if (value.length > DEFAULT_RUNTIME_LIMITS.maxWebhooksPerProject) {
    return `webhooks exceeds the ${DEFAULT_RUNTIME_LIMITS.maxWebhooksPerProject} limit.`;
  }
  const seen = new Set<string>();
  const webhooks: RuntimeWebhookDeclaration[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) return "Each webhook must be an object.";
    for (const key of Object.keys(entry)) {
      if (!ALLOWED_WEBHOOK_KEYS.has(key)) return `Unsupported webhook field: ${key}.`;
    }
    const id = entry.id;
    if (typeof id !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(id) || seen.has(id)) {
      return "Webhook id must be unique lowercase letters, digits and hyphens (max 64).";
    }
    seen.add(id);
    if (!isSafeEndpoint(entry.path)) {
      return `Webhook ${id} path must be a safe local /api/... path.`;
    }
    if (entry.enabled !== undefined && typeof entry.enabled !== "boolean") {
      return `Webhook ${id} enabled must be boolean.`;
    }
    webhooks.push({ id, path: entry.path, enabled: entry.enabled !== false });
  }
  return webhooks;
}

/**
 * Validate the project's runtime contract against the deployment profile.
 * This runs before any provider mutation.
 */
export function resolveRuntimeManifest(files: readonly AgentFile[]): RuntimeManifestResult {
  const plan = planCustomerRuntime(files);
  if ("code" in plan) {
    return {
      ok: false,
      code: plan.code === "UNSUPPORTED_RUNTIME" ? "RUNTIME_MANIFEST_UNSUPPORTED" : "RUNTIME_MANIFEST_INVALID",
      error: plan.error,
    };
  }
  const framework = plan.profile as RuntimeFramework;
  const declaration = files.find((file) => file.path === RUNTIME_MANIFEST_PATH);

  if (!declaration) {
    return {
      ok: true,
      source: "derived",
      plan: { profile: plan.profile, buildCommand: plan.buildCommand, startCommand: plan.startCommand },
      manifest: {
        schemaVersion: 1,
        framework,
        runtime: "nodejs",
        runtimeVersion: "22",
        buildCommand: plan.buildCommand,
        startCommand: plan.startCommand,
        healthCheckPath: "/",
        port: 3000,
        cronJobs: [],
        webhooks: [],
      },
    };
  }

  if (Buffer.byteLength(declaration.content, "utf8") > MAX_MANIFEST_BYTES) {
    return unsupported(`mavly.runtime.json is larger than ${MAX_MANIFEST_BYTES} bytes.`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(declaration.content);
  } catch {
    return invalid("mavly.runtime.json is not valid JSON.");
  }
  if (!isRecord(parsed)) return invalid("mavly.runtime.json must be a JSON object.");

  for (const key of Object.keys(parsed)) {
    if (!ALLOWED_KEYS.has(key)) return invalid(`Unsupported manifest field: ${key}.`);
  }
  if (parsed.schemaVersion !== 1) {
    return unsupported("Only mavly.runtime.json schemaVersion 1 is supported.");
  }
  if (parsed.framework !== framework) {
    return invalid(
      `Manifest framework "${String(parsed.framework)}" does not match the validated project profile "${framework}".`,
    );
  }
  if (parsed.runtime !== "nodejs") {
    return unsupported("Only the nodejs runtime is supported.");
  }
  if (!["22", "24", "26"].includes(String(parsed.runtimeVersion))) {
    return unsupported("runtimeVersion must be a supported LTS: 22, 24 or 26.");
  }
  if (parsed.port !== undefined && parsed.port !== 3000) {
    return invalid("port is fixed at 3000 for the Mavly runtime.");
  }
  if (!isSafeHealthPath(parsed.healthCheckPath)) {
    return invalid("healthCheckPath must be /, /api/health, or a bounded /api/health/... path.");
  }
  if (parsed.buildCommand !== undefined && parsed.buildCommand !== plan.buildCommand) {
    return unsupported("buildCommand must match the validated Mavly build command.");
  }
  if (parsed.startCommand !== undefined && parsed.startCommand !== plan.startCommand) {
    return unsupported("startCommand must match the validated Mavly start command.");
  }

  const cronJobs = parseCronJobs(parsed.cronJobs);
  if (typeof cronJobs === "string") return invalid(cronJobs);
  const webhooks = parseWebhooks(parsed.webhooks);
  if (typeof webhooks === "string") return invalid(webhooks);

  if (framework !== "next-app-router" && (cronJobs.length > 0 || webhooks.length > 0)) {
    return unsupported(
      "Cron jobs and webhooks require a server runtime; Vite and Expo static profiles cannot declare them.",
    );
  }

  return {
    ok: true,
    source: "declared",
    plan: { profile: plan.profile, buildCommand: plan.buildCommand, startCommand: plan.startCommand },
    manifest: {
      schemaVersion: 1,
      framework,
      runtime: "nodejs",
      runtimeVersion: String(parsed.runtimeVersion) as RuntimeManifest["runtimeVersion"],
      buildCommand: plan.buildCommand,
      startCommand: plan.startCommand,
      healthCheckPath: parsed.healthCheckPath,
      port: 3000,
      cronJobs,
      webhooks,
    },
  };
}

export function summarizeManifest(manifest: RuntimeManifest, source: "declared" | "derived") {
  return {
    framework: manifest.framework,
    runtimeVersion: manifest.runtimeVersion,
    healthCheckPath: manifest.healthCheckPath,
    cronJobCount: manifest.cronJobs.length,
    webhookCount: manifest.webhooks.length,
    source,
  };
}
