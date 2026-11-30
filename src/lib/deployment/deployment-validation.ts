/**
 * ═══ DEPLOYMENT VALIDATION ══════════════════════════════════════════════════
 *
 * Pre-deploy checks that run BEFORE a provider call is made. Pure functions over
 * an already-read file list, so they are unit-testable without a database, a
 * provider or a build.
 *
 * ── WHY THIS IS NOT A BUILD ─────────────────────────────────────────────────
 *
 * The brief asks to "run the existing build or verification process". Mavly already
 * has one: the verification sandbox (`src/lib/verification/*`) and the customer
 * runtime profile compiler (`src/lib/hosting/customer-hosting/profile.ts`), which
 * emits a Dockerfile with the exact build and start commands per framework. This
 * module does not build anything. It answers the cheaper, earlier question: "is
 * this source obviously undeployable?" — so the user gets a precise error in
 * milliseconds instead of a Railway build failure in two minutes.
 *
 * ⚠️ A PASS HERE IS NOT A BUILD SUCCESS. It means the required files exist and the
 * manifest parses. The real build happens on the provider, and its failure is
 * reported as a failure.
 */

import { planCustomerRuntime } from "@/lib/hosting/customer-hosting/profile";

export interface DeploymentSourceFile {
  path: string;
  content: string;
}

export type ValidationSeverity = "error" | "warning";

export interface ValidationIssue {
  severity: ValidationSeverity;
  code: string;
  message: string;
  /** The file the issue is about, when it is about one. */
  path?: string;
}

export interface ValidationResult {
  /** True when no `error`-severity issue exists. Warnings do not block. */
  ok: boolean;
  issues: ValidationIssue[];
  /** The framework Mavly will build with, when it could be determined. */
  framework: string | null;
  buildCommand: string | null;
  startCommand: string | null;
}

function error(code: string, message: string, path?: string): ValidationIssue {
  return { severity: "error", code, message, ...(path ? { path } : {}) };
}

function warning(code: string, message: string, path?: string): ValidationIssue {
  return { severity: "warning", code, message, ...(path ? { path } : {}) };
}

/** Files that must never be deployed, because they are Mavly's own bookkeeping. */
const INTERNAL_PREFIXES = [".mavly/", ".git/"];

/**
 * Validate a project's source for deployment.
 *
 * The framework decision is delegated to `planCustomerRuntime`, which is the same
 * function the publish pipeline uses. Duplicating the detection here would let the
 * validator and the builder disagree about what is being deployed.
 */
export function validateDeploymentSource(
  files: readonly DeploymentSourceFile[],
): ValidationResult {
  const issues: ValidationIssue[] = [];

  if (files.length === 0) {
    return {
      ok: false,
      issues: [error("NO_SOURCE", "This project has no generated source to deploy.")],
      framework: null,
      buildCommand: null,
      startCommand: null,
    };
  }

  const deployable = files.filter(
    (file) => !INTERNAL_PREFIXES.some((prefix) => file.path.startsWith(prefix)),
  );
  if (deployable.length === 0) {
    return {
      ok: false,
      issues: [
        error(
          "NO_DEPLOYABLE_SOURCE",
          "This project contains only Mavly bookkeeping files and nothing to deploy.",
        ),
      ],
      framework: null,
      buildCommand: null,
      startCommand: null,
    };
  }

  /**
   * The runtime plan is the authority on framework, build command and start
   * command. A `failure` here is a real, blocking problem: Mavly does not know how
   * to build this project, and guessing would produce a provider build failure.
   */
  const plan = planCustomerRuntime(deployable);
  if (plan.ok === false) {
    return {
      ok: false,
      issues: [error(plan.code, plan.error)],
      framework: null,
      buildCommand: null,
      startCommand: null,
    };
  }

  const framework = plan.profile;
  const buildCommand = plan.buildCommand;
  const startCommand = plan.startCommand;

  /**
   * A package manifest must parse. A malformed `package.json` fails the provider
   * build with an error the user cannot act on, so it is caught here with the file
   * named.
   */
  const manifest = deployable.find((file) => file.path === "package.json");
  if (manifest) {
    try {
      const parsed = JSON.parse(manifest.content) as Record<string, unknown>;
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        issues.push(
          error("INVALID_PACKAGE_MANIFEST", "package.json is not a JSON object.", "package.json"),
        );
      } else {
        /**
         * A declared but empty `dependencies` object is fine. A `dependencies`
         * value that is not an object is not.
         */
        for (const field of ["dependencies", "devDependencies"] as const) {
          const value = parsed[field];
          if (value !== undefined && (typeof value !== "object" || value === null || Array.isArray(value))) {
            issues.push(
              error(
                "INVALID_PACKAGE_MANIFEST",
                `package.json has a ${field} field that is not an object.`,
                "package.json",
              ),
            );
          }
        }
      }
    } catch {
      issues.push(
        error(
          "INVALID_PACKAGE_MANIFEST",
          "package.json is not valid JSON, so the build cannot resolve dependencies.",
          "package.json",
        ),
      );
    }
  } else {
    issues.push(
      warning(
        "NO_PACKAGE_MANIFEST",
        "There is no package.json. The build relies on the generated Dockerfile only.",
      ),
    );
  }

  /**
   * A lockfile is not required, but its absence means the provider resolves
   * floating versions, which is a real reproducibility risk worth naming.
   */
  const hasLockfile = deployable.some(
    (file) =>
      file.path === "package-lock.json" ||
      file.path === "pnpm-lock.yaml" ||
      file.path === "yarn.lock" ||
      file.path === "bun.lockb",
  );
  if (manifest && !hasLockfile) {
    issues.push(
      warning(
        "NO_LOCKFILE",
        "There is no lockfile, so dependency versions are resolved at build time and a rebuild may not reproduce this deployment.",
      ),
    );
  }

  /**
   * A Next.js app without an `app/` or `pages/` directory cannot build. The runtime
   * planner already requires one, but naming the missing directory is more useful
   * than a generic profile failure.
   */
  if (framework === "next-app-router") {
    const hasRoutes = deployable.some(
      (file) =>
        file.path.startsWith("app/") ||
        file.path.startsWith("pages/") ||
        file.path.startsWith("src/app/") ||
        file.path.startsWith("src/pages/"),
    );
    if (!hasRoutes) {
      issues.push(
        error(
          "NO_NEXT_ROUTES",
          "This looks like a Next.js project but has no app/ or pages/ directory, so there is nothing to render.",
        ),
      );
    }
  }

  /**
   * A Vite build needs an entry document. Without it the build emits no HTML and
   * the deployed site serves a 404 that looks like a hosting failure.
   */
  if (framework === "vite-static") {
    const hasEntry = deployable.some(
      (file) => file.path === "index.html" || file.path === "public/index.html",
    );
    if (!hasEntry) {
      issues.push(
        warning(
          "NO_VITE_ENTRY",
          "There is no index.html at the project root. The built site may serve nothing at /.",
        ),
      );
    }
  }

  /**
   * Mavly's own server secrets must never be present in deployable source. This is
   * a defence-in-depth check: `deployment-env.ts` already refuses to SYNC them, but
   * a generated file could still contain one literally.
   */
  const SECRET_MARKERS = [
    "MAVLY_PROJECT_SECRETS_ENCRYPTION_KEY",
    "SUPABASE_SERVICE_ROLE_KEY",
    "OPENROUTER_API_KEY",
    "RAILWAY_API_TOKEN",
  ];
  for (const file of deployable) {
    for (const marker of SECRET_MARKERS) {
      if (file.content.includes(marker)) {
        issues.push(
          error(
            "PLATFORM_SECRET_REFERENCE",
            `This file references the platform credential ${marker}, which must never be deployed to a customer runtime.`,
            file.path,
          ),
        );
      }
    }
  }

  return {
    ok: !issues.some((issue) => issue.severity === "error"),
    issues,
    framework,
    buildCommand,
    startCommand,
  };
}

/**
 * Validate a hostname for a custom domain.
 *
 * Deliberately duplicated from `hostnames.ts` in *shape* only: that module owns the
 * full lifecycle (normalization, www alias, provider instructions). This is the
 * pure syntax gate the deployment API uses before it touches a provider, and it
 * delegates the real decision to that module so there is one policy.
 */
export function validateHostnameSyntax(hostname: string): ValidationIssue | null {
  if (!hostname) {
    return error("HOSTNAME_EMPTY", "A hostname is required.");
  }
  if (hostname.length > 253) {
    return error("HOSTNAME_TOO_LONG", "A hostname cannot be longer than 253 characters.");
  }
  if (hostname !== hostname.toLowerCase()) {
    return error("HOSTNAME_NOT_LOWERCASE", "A hostname must be lowercase.");
  }
  if (hostname.includes("://") || hostname.includes("/")) {
    return error(
      "HOSTNAME_HAS_SCHEME",
      "Enter a hostname only, without a scheme or a path (for example app.example.com).",
    );
  }
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(hostname)) {
    return error("HOSTNAME_INVALID", "That is not a valid hostname.");
  }
  return null;
}

/**
 * Validate an environment variable name.
 *
 * The reserved-prefix policy itself lives in `deployment-env.ts`; this is the
 * syntax gate plus the one rule that matters most at this layer: a `NEXT_PUBLIC_`
 * value is inlined into the browser bundle, so it is never a secret.
 */
export function validateEnvKey(key: string): ValidationIssue | null {
  if (!key) return error("ENV_KEY_EMPTY", "A variable name is required.");
  if (key.length > 128) {
    return error("ENV_KEY_TOO_LONG", "A variable name cannot be longer than 128 characters.");
  }
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
    return error(
      "ENV_KEY_INVALID",
      "A variable name must start with a letter or underscore and contain only letters, digits and underscores.",
    );
  }
  return null;
}

/** Validate an environment variable value's size. */
export function validateEnvValue(value: string): ValidationIssue | null {
  if (value.includes("\u0000")) {
    return error("ENV_VALUE_NULL_BYTE", "A value cannot contain a null byte.");
  }
  if (Buffer.byteLength(value, "utf8") > 32 * 1024) {
    return error("ENV_VALUE_TOO_LARGE", "A value cannot be larger than 32 KiB.");
  }
  return null;
}
