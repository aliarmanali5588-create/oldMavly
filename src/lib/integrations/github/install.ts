/**
 * Self-service GitHub App installation URL.
 *
 * ⚠️ The `installation_id`, `setup_action` and account fields GitHub appends to
 * the Setup URL are NOT proof of anything. The state we sign here only carries
 * a safe local return path and a nonce; the setup route verifies the real
 * installation through authenticated GitHub APIs.
 *
 * ⚠️ The App slug is required configuration, not a guess. Without it the
 * install action fails closed with a diagnostic instead of sending the user to
 * a made-up URL.
 */

import { createHmac, timingSafeEqual } from "node:crypto";

import type { GithubIntegrationConfig } from "./config";
import { safeReturnTo } from "./crypto";

const STATE_TTL_MS = 15 * 60 * 1000;

export interface InstallState {
  returnTo: string;
  nonce: string;
  issuedAt: number;
}

export type InstallUrlResult =
  | { ok: true; authorizationUrl: string }
  | { ok: false; code: "APP_SLUG_MISSING" | "APP_SLUG_INVALID" | "INVALID_RETURN_TO" };

function slugFromEnv(env: NodeJS.ProcessEnv = process.env): string {
  return (env.GITHUB_APP_SLUG ?? "").trim();
}

function sign(config: GithubIntegrationConfig, payload: string): string {
  return createHmac("sha256", config.encryptionKey).update(payload).digest("base64url");
}

/** Build the official GitHub App installation URL with a signed local state. */
export function buildInstallUrl(
  config: GithubIntegrationConfig,
  requestedReturnTo: unknown,
  env: NodeJS.ProcessEnv = process.env,
): InstallUrlResult {
  const slug = slugFromEnv(env);
  if (!slug) return { ok: false, code: "APP_SLUG_MISSING" };
  if (!/^[a-z0-9-]{1,100}$/i.test(slug)) return { ok: false, code: "APP_SLUG_INVALID" };

  const returnTo = safeReturnTo(requestedReturnTo);
  if (!returnTo) return { ok: false, code: "INVALID_RETURN_TO" };

  const state: InstallState = {
    returnTo,
    nonce: createHmac("sha256", config.encryptionKey)
      .update(`${Date.now()}:${Math.random()}`)
      .digest("hex")
      .slice(0, 32),
    issuedAt: Date.now(),
  };
  const payload = Buffer.from(JSON.stringify(state), "utf8").toString("base64url");
  const signed = `${payload}.${sign(config, payload)}`;
  const url = new URL(`https://github.com/apps/${encodeURIComponent(slug)}/installations/new`);
  url.searchParams.set("state", signed);
  return { ok: true, authorizationUrl: url.toString() };
}

/** Verify a state we issued. Never trusts installation_id from the URL. */
export function verifyInstallState(
  config: GithubIntegrationConfig,
  state: string | null | undefined,
): string | null {
  if (!state || state.length > 2048) return null;
  const [payload, signature, extra] = state.split(".");
  if (!payload || !signature || extra !== undefined) return null;

  const expected = Buffer.from(sign(config, payload), "utf8");
  const received = Buffer.from(signature, "utf8");
  if (expected.length !== received.length || !timingSafeEqual(expected, received)) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const row = parsed as Partial<InstallState>;
  if (
    typeof row.returnTo !== "string" ||
    typeof row.nonce !== "string" ||
    typeof row.issuedAt !== "number" ||
    !Number.isFinite(row.issuedAt)
  ) return null;
  if (Date.now() - row.issuedAt > STATE_TTL_MS || row.issuedAt > Date.now() + 60_000) return null;
  return safeReturnTo(row.returnTo);
}
