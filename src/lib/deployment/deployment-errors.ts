/**
 * ═══ DEPLOYMENT ERRORS ══════════════════════════════════════════════════════
 *
 * One place that turns a failure — provider, validation, database, or lifecycle —
 * into a response the API returns and the UI can act on.
 *
 * ── THE RULE THIS MODULE EXISTS TO ENFORCE ──────────────────────────────────
 *
 * Every failure carries a `stage` (where it happened), a `code` (what it was) and a
 * `fix` (what the user can actually do). A failure with no actionable next step is
 * a support ticket, and the UI has nowhere to send one — so a code without a fix is
 * a bug in this table, not a valid state.
 *
 * ⚠️ NOTHING HERE ACCEPTS RAW PROVIDER TEXT. Messages are either authored here or
 * already redacted upstream.
 */

export type DeploymentFailureStage =
  | "validation"
  | "authorization"
  | "provider"
  | "build"
  | "health"
  | "domain"
  | "configuration"
  | "internal";

export interface DeploymentErrorPayload {
  stage: DeploymentFailureStage;
  code: string;
  /** One sentence: what happened. */
  message: string;
  /** One sentence: what the user can do. Never "contact support" by default. */
  fix: string | null;
  /** Whether trying the same action again could plausibly work. */
  retryable: boolean;
}

export interface DeploymentErrorResponse {
  ok: false;
  error: string;
  code: string;
  status: number;
  details: DeploymentErrorPayload;
  retryAfterSeconds?: number;
}

/**
 * The known failure catalogue.
 *
 * Each entry is a real failure this system can produce, with the fix a user can
 * perform. A code that is not here still returns a truthful payload — it just has
 * no authored fix, and the UI shows the message alone rather than inventing advice.
 */
const CATALOGUE: Record<
  string,
  { stage: DeploymentFailureStage; message: string; fix: string | null; retryable: boolean }
> = {
  // ── Authorization ────────────────────────────────────────────────────────
  PROJECT_NOT_FOUND: {
    stage: "authorization",
    message: "This project does not exist or is not yours.",
    fix: null,
    retryable: false,
  },
  DEPLOYMENT_NOT_FOUND: {
    stage: "authorization",
    message: "That deployment does not exist on this project.",
    fix: null,
    retryable: false,
  },
  CROSS_PROJECT_ACCESS: {
    stage: "authorization",
    message: "That deployment belongs to a different project.",
    fix: null,
    retryable: false,
  },

  // ── Validation ───────────────────────────────────────────────────────────
  NO_SOURCE: {
    stage: "validation",
    message: "This project has no generated source to deploy.",
    fix: "Generate the application first, then publish.",
    retryable: false,
  },
  NO_DEPLOYABLE_SOURCE: {
    stage: "validation",
    message: "This project contains only Mavly bookkeeping files and nothing to deploy.",
    fix: "Generate the application first, then publish.",
    retryable: false,
  },
  INVALID_PACKAGE_MANIFEST: {
    stage: "validation",
    message: "package.json is not valid, so the build cannot resolve dependencies.",
    fix: "Ask the agent to fix package.json, then publish again.",
    retryable: false,
  },
  UNSUPPORTED_RUNTIME: {
    stage: "validation",
    message: "Mavly cannot build this project's runtime configuration.",
    fix: "Custom Docker, Railway or monorepo build configuration is not supported. Ask the agent to use a standard Next.js, Vite or Expo web layout.",
    retryable: false,
  },
  NO_NEXT_ROUTES: {
    stage: "validation",
    message: "This Next.js project has no app/ or pages/ directory, so there is nothing to render.",
    fix: "Ask the agent to create the application routes.",
    retryable: false,
  },
  PLATFORM_SECRET_REFERENCE: {
    stage: "validation",
    message: "A generated file references a Mavly platform credential.",
    fix: "Ask the agent to remove the reference. Platform credentials are never deployed to a customer runtime.",
    retryable: false,
  },
  GENERATION_INCOMPLETE: {
    stage: "validation",
    message: "Generation is still running for this project.",
    fix: "Wait for generation to finish, then publish.",
    retryable: true,
  },

  // ── Provider ─────────────────────────────────────────────────────────────
  PROVIDER_NOT_CONFIGURED: {
    stage: "provider",
    message: "Railway customer publishing is not enabled on this deployment.",
    fix: null,
    retryable: false,
  },
  PROVIDER_UNAUTHORIZED: {
    stage: "provider",
    message: "Railway rejected the platform credential.",
    fix: "This is an operator issue. The platform's Railway token needs to be replaced.",
    retryable: false,
  },
  PROVIDER_RATE_LIMITED: {
    stage: "provider",
    message: "Railway is rate limiting Mavly.",
    fix: "Wait a minute and try again.",
    retryable: true,
  },
  PROVIDER_TIMEOUT: {
    stage: "provider",
    message: "Railway did not answer in time.",
    fix: "The operation may still have been accepted. Check the deployment status before retrying.",
    retryable: true,
  },
  PROVIDER_UNAVAILABLE: {
    stage: "provider",
    message: "Railway could not be reached.",
    fix: "Try again shortly.",
    retryable: true,
  },
  PROVIDER_REJECTED: {
    stage: "provider",
    message: "Railway refused the request.",
    fix: null,
    retryable: false,
  },

  // ── Build ────────────────────────────────────────────────────────────────
  RAILWAY_DEPLOY_FAILED: {
    stage: "build",
    message: "The Railway build or deploy failed.",
    fix: "Open the build logs to see the failing step, fix the source, then publish again.",
    retryable: false,
  },
  RAILWAY_APP_HEALTH_FAILED: {
    stage: "health",
    message: "The application built and deployed but did not answer its health check.",
    fix: "The app may be crashing on start or listening on the wrong port. Open the runtime logs, then publish again.",
    retryable: false,
  },

  // ── Lifecycle / state ────────────────────────────────────────────────────
  INVALID_STATE: {
    stage: "internal",
    message: "This deployment is not in a state where that action is possible.",
    fix: null,
    retryable: false,
  },
  HOSTING_ATTEMPT_IN_FLIGHT: {
    stage: "internal",
    message: "Another deployment is already running for this project.",
    fix: "Wait for it to finish before starting another.",
    retryable: true,
  },
  NO_ROLLBACK_TARGET: {
    stage: "internal",
    message: "There is no previous deployment to roll back to.",
    fix: null,
    retryable: false,
  },
  ROLLBACK_TARGET_UNKNOWN: {
    stage: "internal",
    message: "The previous deployment has no recorded source commit, so it cannot be rolled back safely.",
    fix: "Publish a new version instead.",
    retryable: false,
  },
  ROLLBACK_NOT_ELIGIBLE: {
    stage: "provider",
    message: "Railway no longer retains the image for that deployment.",
    fix: "Railway keeps a limited number of previous images. Publish a new version instead.",
    retryable: false,
  },
  CAPABILITY_UNSUPPORTED: {
    stage: "provider",
    message: "The hosting provider does not support that operation.",
    fix: null,
    retryable: false,
  },
  ENVIRONMENT_DELETE_REFUSED: {
    stage: "configuration",
    message: "A production environment cannot be deleted.",
    fix: null,
    retryable: false,
  },

  // ── Domain ───────────────────────────────────────────────────────────────
  HOSTNAME_INVALID: {
    stage: "domain",
    message: "That is not a valid hostname.",
    fix: "Enter a hostname only, without a scheme or path, for example app.example.com.",
    retryable: false,
  },
  HOSTNAME_TAKEN: {
    stage: "domain",
    message: "That hostname is already attached to another service.",
    fix: "Remove it from the other service first, or use a different subdomain.",
    retryable: false,
  },
  DOMAIN_SCHEMA_REQUIRED: {
    stage: "domain",
    message: "Custom domains need a database migration that has not been applied.",
    fix: null,
    retryable: false,
  },

  // ── Configuration ────────────────────────────────────────────────────────
  ENV_KEY_INVALID: {
    stage: "configuration",
    message: "That is not a valid environment variable name.",
    fix: "Use letters, digits and underscores, starting with a letter or underscore.",
    retryable: false,
  },
  ENV_VALUE_TOO_LARGE: {
    stage: "configuration",
    message: "That value is larger than the 32 KiB limit.",
    fix: null,
    retryable: false,
  },
  ENV_SYNC_NOT_VERIFIED: {
    stage: "configuration",
    message: "Railway did not confirm the new variable values.",
    fix: "Re-save the variable and publish again. A variable is not active in production until the provider confirms it.",
    retryable: true,
  },

  // ── Internal ─────────────────────────────────────────────────────────────
  MIGRATION_REQUIRED: {
    stage: "internal",
    message: "This feature needs a database migration that has not been applied.",
    fix: null,
    retryable: false,
  },
  UNKNOWN: {
    stage: "internal",
    message: "The deployment operation failed.",
    fix: "Try again. If it keeps failing, the build or runtime logs usually name the cause.",
    retryable: true,
  },
};

/**
 * Build a failure payload from a code.
 *
 * An unknown code still produces a truthful payload: the message is the caller's
 * own (already-redacted) text, the stage is `internal`, and `fix` is `null` rather
 * than fabricated advice.
 */
export function deploymentErrorPayload(
  code: string,
  overrides: Partial<DeploymentErrorPayload> = {},
): DeploymentErrorPayload {
  const known = CATALOGUE[code];
  if (known) {
    return {
      stage: known.stage,
      code,
      message: known.message,
      fix: known.fix,
      retryable: known.retryable,
      ...overrides,
    };
  }
  return {
    stage: "internal",
    code,
    message: overrides.message ?? "The deployment operation failed.",
    fix: null,
    retryable: true,
    ...overrides,
  };
}

/** Assemble the full API error envelope. */
export function deploymentErrorResponse(
  status: number,
  code: string,
  overrides: Partial<DeploymentErrorPayload> = {},
  retryAfterSeconds?: number,
): DeploymentErrorResponse {
  const details = deploymentErrorPayload(code, overrides);
  return {
    ok: false,
    error: details.message,
    code,
    status,
    details,
    ...(retryAfterSeconds ? { retryAfterSeconds } : {}),
  };
}

/** True when this code is one the catalogue knows about. Used by tests. */
export function isKnownDeploymentErrorCode(code: string): boolean {
  return Object.prototype.hasOwnProperty.call(CATALOGUE, code);
}

/** Every authored code. Used by tests to keep the catalogue honest. */
export function deploymentErrorCodes(): string[] {
  return Object.keys(CATALOGUE);
}
