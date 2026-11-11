/**
 * ═══ CUSTOMER RUNTIME CONFIGURATION (PURE) ══════════════════════════════════
 *
 * Plans the variables Mavly injects into ONE customer Railway service. Pure: no
 * environment is read, no provider is called, nothing is logged.
 *
 * ⚠️ THIS MODULE NEVER HANDLES A SECRET IT DID NOT RECEIVE EXPLICITLY. Project
 * secret values are write-only by design (`src/lib/hosting/secret-sync.ts`): the
 * authenticated role cannot read `value_ciphertext` and there is no read API.
 * Their correct Railway path is save-time write-through, not a batch read at
 * publish. `DATABASE_URL` is accepted only when a server-only caller already
 * holds it.
 *
 * ⚠️ A PLATFORM CREDENTIAL CAN NEVER BE INJECTED. The reserved list below is a
 * deny list, not a suggestion: a caller that supplies one gets a refusal, and a
 * name that would shadow a platform configuration is refused even if its value
 * looks harmless.
 */

export const RAILWAY_RUNTIME_ENV_ENABLED_ENV = "MAVLY_RAILWAY_RUNTIME_ENV_ENABLED";

/** Variables Mavly owns. A customer value may never shadow one. */
export const RESERVED_PLATFORM_ENV_KEYS: readonly string[] = [
  "RAILWAY_API_TOKEN",
  "RAILWAY_WORKSPACE_ID",
  "RAILWAY_PROJECT_ID",
  "RAILWAY_ENVIRONMENT_ID",
  "RAILWAY_SERVICE_ID",
  "SUPABASE_SERVICE_ROLE_KEY",
  "SUPABASE_URL",
  "NEXT_PUBLIC_SUPABASE_URL",
  "NEXT_PUBLIC_SUPABASE_ANON_KEY",
  "OPENROUTER_API_KEY",
  "CLOUDFLARE_API_TOKEN",
  "CLOUDFLARE_ZONE_ID",
  "CLOUDFLARE_ZONE_NAME",
  "CRON_SECRET",
  "VERCEL_API_TOKEN",
  "VERCEL_TOKEN",
  "VERCEL_OIDC_TOKEN",
  "VERCEL_PROJECT_ID",
  "E2B_API_KEY",
  "NEON_API_KEY",
  "NEON_ORG_ID",
  "NEON_REGION_ID",
  "MAVLY_PROJECT_SECRETS_ENCRYPTION_KEY",
  "MAVLY_INTEGRATION_ENCRYPTION_KEY",
  "MAVLY_MANAGED_BACKENDS_ENCRYPTION_KEY",
  "MAVLY_MANAGED_BACKENDS_RPC_SECRET",
  "MAVLY_BUSINESS_INTEGRATIONS_RPC_SECRET",
];

const RESERVED_PREFIXES = ["MAVLY_", "RAILWAY_", "SUPABASE_", "NEXT_PUBLIC_", "VERCEL_", "NEON_", "E2B_", "CLOUDFLARE_"];

const ENV_KEY = /^[A-Z][A-Z0-9_]{0,127}$/;
const FORBIDDEN_VALUE_CHARS = /[\u0000\r\n]/;

export type RuntimeEnvProblem =
  | "invalid_app_origin"
  | "invalid_port"
  | "invalid_node_env"
  | "invalid_database_url"
  | "reserved_name"
  | "invalid_value";

export type RuntimeEnvPlanResult =
  | { ok: true; data: { variables: Record<string, string>; names: string[] } }
  | { ok: false; problem: RuntimeEnvProblem; message: string };

/** Narrow a plan result without relying on discriminated-union truthiness. */
export function isRuntimeEnvPlanFailure(
  result: RuntimeEnvPlanResult,
): result is Extract<RuntimeEnvPlanResult, { ok: false }> {
  return result.ok === false;
}

/** Deployment-time gate. Off unless the operator opts in explicitly. */
export function railwayRuntimeEnvEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return /^(1|true|yes|on)$/i.test((env[RAILWAY_RUNTIME_ENV_ENABLED_ENV] ?? "").trim());
}

/**
 * The exact names this planner owns.
 *
 * ⚠️ IT IS AN ALLOWLIST, NOT AN EXCEPTION. `MAVLY_APP_ORIGIN` necessarily trips
 * the reserved `MAVLY_` prefix, so only these fixed names bypass that check.
 * A customer-supplied `MAVLY_*` name is still refused by
 * `runtimeEnvKeyRejectionReason`.
 */
const PLANNER_OWNED_KEYS = new Set(["NODE_ENV", "PORT", "MAVLY_APP_ORIGIN", "DATABASE_URL"]);

/** Why a key may not be injected, or `null` when it is allowed. */
export function runtimeEnvKeyRejectionReason(name: string): string | null {
  const key = name.trim();
  if (!ENV_KEY.test(key)) {
    return "Environment variable names must be uppercase letters, digits and underscores, starting with a letter.";
  }
  if (
    RESERVED_PLATFORM_ENV_KEYS.includes(key) ||
    RESERVED_PREFIXES.some((prefix) => key.startsWith(prefix))
  ) {
    return "This name is reserved for Mavly platform configuration.";
  }
  return null;
}

function parseOrigin(raw: string): string | null {
  const value = raw.trim();
  if (!value || /\s/.test(value)) return null;
  try {
    const url = new URL(value);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      (url.pathname !== "/" && url.pathname !== "")
    ) {
      return null;
    }
    return url.origin;
  } catch {
    return null;
  }
}

/**
 * A PostgreSQL URL the customer's own runtime may use.
 *
 * Accepts `postgres://` or `postgresql://`, requires a host, a database name, a
 * username and a password. The value is never logged; a failure says which rule
 * failed, not what was supplied.
 */
export function isAcceptableDatabaseUrl(raw: string): boolean {
  const value = raw.trim();
  if (!value || /\s/.test(value) || FORBIDDEN_VALUE_CHARS.test(value)) return false;
  try {
    const url = new URL(value);
    return (
      (url.protocol === "postgres:" || url.protocol === "postgresql:") &&
      Boolean(url.hostname) &&
      url.pathname.length > 1 &&
      Boolean(url.username) &&
      Boolean(url.password)
    );
  } catch {
    return false;
  }
}

/**
 * Plan the service's runtime variables.
 *
 * `databaseUrl` is optional on purpose: a project without a database must not
 * receive a fabricated one, and a project whose database is still being migrated
 * must not receive a stale one.
 */
export function planRuntimeEnvironment(input: {
  appOrigin: string;
  port?: number;
  nodeEnv?: string;
  databaseUrl?: string | null;
}): RuntimeEnvPlanResult {
  const origin = parseOrigin(input.appOrigin);
  if (!origin) {
    return {
      ok: false,
      problem: "invalid_app_origin",
      message: "The customer app origin must be an absolute https origin.",
    };
  }

  const port = input.port ?? 3000;
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    return { ok: false, problem: "invalid_port", message: "The runtime port is invalid." };
  }

  const nodeEnv = input.nodeEnv ?? "production";
  if (nodeEnv !== "production") {
    return {
      ok: false,
      problem: "invalid_node_env",
      message: "A customer service is always started with NODE_ENV=production.",
    };
  }

  const variables: Record<string, string> = {
    NODE_ENV: nodeEnv,
    PORT: String(port),
    MAVLY_APP_ORIGIN: origin,
  };

  if (input.databaseUrl !== undefined && input.databaseUrl !== null) {
    if (!isAcceptableDatabaseUrl(input.databaseUrl)) {
      return {
        ok: false,
        problem: "invalid_database_url",
        message: "The customer database URL is not a usable PostgreSQL connection string.",
      };
    }
    variables.DATABASE_URL = input.databaseUrl.trim();
  }

  for (const name of Object.keys(variables)) {
    const rejection = PLANNER_OWNED_KEYS.has(name)
      ? null
      : runtimeEnvKeyRejectionReason(name);
    if (rejection) {
      return { ok: false, problem: "reserved_name", message: rejection };
    }
    if (FORBIDDEN_VALUE_CHARS.test(variables[name])) {
      return { ok: false, problem: "invalid_value", message: `The value for ${name} is not valid.` };
    }
  }

  return {
    ok: true,
    data: { variables, names: Object.keys(variables).sort() },
  };
}

/**
 * Names the provider must report after a sync. Pure, so a test can prove that a
 * successful API boolean alone is not treated as success.
 */
export function missingInjectedNames(
  plan: readonly string[],
  presentNames: readonly string[],
): string[] {
  const present = new Set(presentNames.map((name) => name.trim()));
  return plan.filter((name) => !present.has(name));
}
