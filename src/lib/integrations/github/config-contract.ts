/**
 * Client-safe shape of the GitHub integration's configuration diagnostics.
 *
 * ⚠️ THIS FILE CONTAINS NO ENVIRONMENT READS AND NO CREDENTIALS. The server-only
 * loader in `./config` produces this shape; browser code and tests can consume
 * the type without importing the loader or the decryption key.
 *
 * The values below are deliberately limited to presence/validity metadata and
 * machine-readable reason codes. A client secret, an encryption key, a client
 * id, a callback hostname and a reversible fingerprint never appear here.
 */

export const GITHUB_CONFIG_FIELDS = [
  "clientId",
  "clientSecret",
  "redirectUri",
  "encryptionKey",
] as const;

export type GithubConfigField = (typeof GITHUB_CONFIG_FIELDS)[number];

export type GithubConfigRuntime =
  | "production"
  | "preview"
  | "development"
  | "unknown";

export type GithubConfigIssueCode =
  | "CLIENT_ID_MISSING"
  | "CLIENT_ID_INVALID"
  | "CLIENT_SECRET_MISSING"
  | "CLIENT_SECRET_INVALID"
  | "REDIRECT_URI_MISSING"
  | "REDIRECT_URI_INVALID"
  | "REDIRECT_URI_QUERY_OR_FRAGMENT"
  | "REDIRECT_URI_WRONG_PATH"
  | "REDIRECT_URI_INSECURE"
  | "REDIRECT_URI_CREDENTIALS"
  | "ENCRYPTION_KEY_MISSING"
  | "ENCRYPTION_KEY_INVALID_ENCODING"
  | "ENCRYPTION_KEY_WRONG_LENGTH";

export type GithubConfigIssueStatus = "missing" | "invalid";

export interface GithubConfigIssue {
  field: GithubConfigField;
  status: GithubConfigIssueStatus;
  code: GithubConfigIssueCode;
}

export type GithubConfigFieldState = "missing" | "invalid" | "valid" | "present";

export interface GithubConfigRequirements {
  clientId: GithubConfigFieldState;
  clientSecret: GithubConfigFieldState;
  redirectUri: GithubConfigFieldState;
  encryptionKey: GithubConfigFieldState;
}

export interface GithubConfigDiagnosticView {
  status: "ready" | "unavailable";
  /** The runtime that read the variables. A preview deployment is not production. */
  runtime: GithubConfigRuntime;
  requirements: GithubConfigRequirements;
  issues: GithubConfigIssue[];
}
