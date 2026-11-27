/**
 * Server-only configuration for the GitHub integration.
 *
 * ⚠️ THIS MODULE IS SERVER-ONLY. It reads secrets from `process.env`. Never
 * import it from a client component and never give these variables a
 * `NEXT_PUBLIC_` prefix — the client secret and the encryption key would end
 * up in the browser bundle.
 *
 * The integration is a GITHUB APP used with USER-TO-SERVER tokens: the user
 * authorizes Mavly in GitHub's own OAuth screen, and the token Mavly keeps
 * acts as that user, limited to the repositories the user granted and to the
 * App's own permissions.
 *
 * ⚠️ IT IS NOT A PERSONAL ACCESS TOKEN OF THE PLATFORM OWNER. Every Mavly user
 * gets their own token, and revoking the App's authorization in GitHub ends
 * that user's access immediately.
 *
 * ⚠️ ONE LOADER, READ AT CALL TIME. Every GitHub route and the callback use
 * `githubIntegrationConfig()`. Nothing here is cached at module evaluation, so
 * a runtime that receives different variables on a later invocation is read
 * correctly. The only browser-visible output is the metadata in
 * `GithubConfigDiagnosticView`; no value, hash or fingerprint leaves here.
 */

import type {
  GithubConfigDiagnosticView,
  GithubConfigFieldState,
  GithubConfigIssue,
  GithubConfigIssueCode,
  GithubConfigRuntime,
  GithubConfigRequirements,
} from "./config-contract";

export const GITHUB_OAUTH_CALLBACK_PATH = "/auth/github/callback";

/** The fixed GitHub endpoints. Nothing here is built from user input. */
export const GITHUB_AUTHORIZE_URL = "https://github.com/login/oauth/authorize";
export const GITHUB_TOKEN_URL = "https://github.com/login/oauth/access_token";
export const GITHUB_API_URL = "https://api.github.com";

export interface GithubIntegrationConfig {
  /** The GitHub App's client id. */
  clientId: string;
  /** The GitHub App's client secret. */
  clientSecret: string;
  /** The exact callback URL registered on the App. */
  redirectUri: string;
  /** 32 bytes, base64-encoded: the key that encrypts stored tokens. */
  encryptionKey: Buffer;
}

/** Kept as an alias so existing callers that inspect `reason` still compile. */
export type GithubIntegrationConfigProblem = GithubConfigIssueCode;

export type GithubConfigResolution =
  | {
      ok: true;
      config: GithubIntegrationConfig;
      diagnostics: GithubConfigDiagnosticView;
    }
  | {
      ok: false;
      reason: GithubIntegrationConfigProblem;
      diagnostics: GithubConfigDiagnosticView;
    };

type RedirectResult =
  | { ok: true; value: string }
  | { ok: false; code: GithubConfigIssueCode };

type KeyResult =
  | { ok: true; key: Buffer }
  | { ok: false; code: GithubConfigIssueCode };

function readEnv(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  return typeof value === "string" ? value : "";
}

function runtimeFromEnv(env: NodeJS.ProcessEnv): GithubConfigRuntime {
  const vercel = readEnv(env, "VERCEL_ENV").trim().toLowerCase();
  if (vercel === "production" || vercel === "preview" || vercel === "development") {
    return vercel;
  }
  const node = readEnv(env, "NODE_ENV").trim().toLowerCase();
  if (node === "production") return "production";
  if (node === "development") return "development";
  return "unknown";
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1";
}

/**
 * The callback URL must be the path this app actually serves, must carry no
 * query string or fragment, and must be https (or http on loopback, for local
 * work). It is never silently normalized: a trailing slash or a bare path is
 * a configuration error, because GitHub compares callback URLs exactly.
 */
function parseRedirectUri(value: string): RedirectResult {
  const trimmed = value.trim();
  if (!trimmed) return { ok: false, code: "REDIRECT_URI_MISSING" };
  if (trimmed.includes("?") || trimmed.includes("#")) {
    return { ok: false, code: "REDIRECT_URI_QUERY_OR_FRAGMENT" };
  }

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return { ok: false, code: "REDIRECT_URI_INVALID" };
  }

  if (url.username || url.password) {
    return { ok: false, code: "REDIRECT_URI_CREDENTIALS" };
  }
  if (url.pathname !== GITHUB_OAUTH_CALLBACK_PATH) {
    return { ok: false, code: "REDIRECT_URI_WRONG_PATH" };
  }
  if (url.protocol === "https:") return { ok: true, value: url.toString() };
  if (url.protocol === "http:" && isLoopbackHost(url.hostname)) {
    return { ok: true, value: url.toString() };
  }
  return { ok: false, code: "REDIRECT_URI_INSECURE" };
}

/**
 * A canonical 32-byte key, base64 or unpadded base64url. `Buffer.from` is
 * permissive about malformed input, so this also checks the canonical form:
 * a wrong alphabet, stray punctuation, non-canonical padding bits or a quoted
 * value is refused instead of silently deriving a different key.
 */
function parseEncryptionKey(value: string): KeyResult {
  const trimmed = value.trim();
  if (!trimmed) return { ok: false, code: "ENCRYPTION_KEY_MISSING" };
  if (/\s/.test(trimmed)) {
    return { ok: false, code: "ENCRYPTION_KEY_INVALID_ENCODING" };
  }

  const normalized = trimmed.replace(/-/g, "+").replace(/_/g, "/");
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(normalized)) {
    return { ok: false, code: "ENCRYPTION_KEY_INVALID_ENCODING" };
  }

  const padding = normalized.length % 4 === 0 ? "" : "=".repeat(4 - (normalized.length % 4));
  const key = Buffer.from(`${normalized}${padding}`, "base64");

  /**
   * A hex key is the common operator mistake here: every character is in the
   * base64 alphabet, but it decodes to 48 bytes. Report it as an ENCODING
   * problem, not as "wrong length", so the fix is obvious. A truncated or
   * otherwise canonical-but-short value is a LENGTH problem.
   */
  if (key.length !== 32) {
    if (/^[0-9a-f]+$/i.test(trimmed)) {
      return { ok: false, code: "ENCRYPTION_KEY_INVALID_ENCODING" };
    }
    return { ok: false, code: "ENCRYPTION_KEY_WRONG_LENGTH" };
  }

  const canonical = key.toString("base64");
  const canonicalUnpadded = canonical.replace(/=+$/, "");
  const canonicalBase64Url = canonicalUnpadded.replace(/\+/g, "-").replace(/\//g, "_");
  if (
    trimmed !== canonical &&
    trimmed !== canonicalUnpadded &&
    trimmed !== canonicalBase64Url
  ) {
    return { ok: false, code: "ENCRYPTION_KEY_INVALID_ENCODING" };
  }

  return { ok: true, key };
}

function issue(
  field: GithubConfigIssue["field"],
  status: GithubConfigIssue["status"],
  code: GithubConfigIssueCode,
): GithubConfigIssue {
  return { field, status, code };
}

function readCredential(
  env: NodeJS.ProcessEnv,
  name: string,
  field: "clientId" | "clientSecret",
  missingCode: GithubConfigIssueCode,
  invalidCode: GithubConfigIssueCode,
): { value: string; state: GithubConfigFieldState; problems: GithubConfigIssue[] } {
  const raw = readEnv(env, name);
  const value = raw.trim();
  if (!value) {
    return { value, state: "missing", problems: [issue(field, "missing", missingCode)] };
  }
  if (/\s/.test(value)) {
    return { value, state: "invalid", problems: [issue(field, "invalid", invalidCode)] };
  }
  return { value, state: "valid", problems: [] };
}

/**
 * The single authoritative GitHub configuration resolver.
 *
 * `env` is injectable only so tests can exercise every validation branch
 * without touching a real process. Production callers use `process.env`.
 */
export function githubIntegrationConfig(
  env: NodeJS.ProcessEnv = process.env,
): GithubConfigResolution {
  const client = readCredential(
    env,
    "GITHUB_APP_CLIENT_ID",
    "clientId",
    "CLIENT_ID_MISSING",
    "CLIENT_ID_INVALID",
  );
  const secret = readCredential(
    env,
    "GITHUB_APP_CLIENT_SECRET",
    "clientSecret",
    "CLIENT_SECRET_MISSING",
    "CLIENT_SECRET_INVALID",
  );

  const redirectRaw = readEnv(env, "GITHUB_OAUTH_REDIRECT_URI");
  const redirect = parseRedirectUri(redirectRaw);
  const redirectState: GithubConfigFieldState = !redirectRaw.trim()
    ? "missing"
    : redirect.ok
      ? "valid"
      : "invalid";

  const keyRaw = readEnv(env, "MAVLY_INTEGRATION_ENCRYPTION_KEY");
  const key = parseEncryptionKey(keyRaw);
  const keyState: GithubConfigFieldState = !keyRaw.trim()
    ? "missing"
    : key.ok
      ? "valid"
      : "invalid";

  const requirements: GithubConfigRequirements = {
    clientId: client.state,
    clientSecret: secret.state,
    redirectUri: redirectState,
    encryptionKey: keyState,
  };

  const problems: GithubConfigIssue[] = [
    ...client.problems,
    ...secret.problems,
    /**
     * `in`-narrowing, not `!x.ok`: this project compiles with `strict: false`,
     * so a boolean discriminant does not narrow the union and `.code` would be
     * read on the success branch.
     */
    ...("code" in redirect
      ? [
          issue(
            "redirectUri",
            redirect.code === "REDIRECT_URI_MISSING" ? "missing" : "invalid",
            redirect.code,
          ),
        ]
      : []),
    ...("code" in key
      ? [
          issue(
            "encryptionKey",
            key.code === "ENCRYPTION_KEY_MISSING" ? "missing" : "invalid",
            key.code,
          ),
        ]
      : []),
  ];

  const diagnostics: GithubConfigDiagnosticView = {
    status: problems.length === 0 ? "ready" : "unavailable",
    runtime: runtimeFromEnv(env),
    requirements,
    issues: problems,
  };

  if (!client.value || !secret.value || !redirect.ok || !key.ok || problems.length > 0) {
    return {
      ok: false,
      reason: problems[0]?.code ?? "CLIENT_ID_MISSING",
      diagnostics,
    };
  }

  return {
    ok: true,
    config: {
      clientId: client.value,
      clientSecret: secret.value,
      redirectUri: redirect.value,
      encryptionKey: key.key,
    },
    diagnostics,
  };
}
