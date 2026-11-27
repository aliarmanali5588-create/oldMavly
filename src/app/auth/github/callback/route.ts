import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

import { getCurrentUser } from "@/lib/supabase/server";
import {
  githubIntegrationConfig,
  type GithubIntegrationConfig,
} from "@/lib/integrations/github/config";
import {
  decryptSecret,
  safeReturnTo,
  sha256Base64Url,
} from "@/lib/integrations/github/crypto";
import {
  exchangeAuthorizationCode,
  getViewer,
  isGithubFailure,
  revokeAccessToken,
} from "@/lib/integrations/github/oauth";
import {
  consumeOAuthState,
  getConnection,
  isGithubStoreFailure,
  saveConnection,
} from "@/lib/integrations/github/store";

const DEFAULT_RETURN = "/dashboard";

function redirectWith(
  request: NextRequest,
  path: string,
  values: Record<string, string>,
): NextResponse {
  const url = new URL(safeReturnTo(path) ?? DEFAULT_RETURN, request.nextUrl.origin);
  for (const [key, value] of Object.entries(values)) {
    url.searchParams.set(key, value);
  }
  const response = NextResponse.redirect(url, 303);
  response.headers.set(
    "cache-control",
    "private, no-store, no-cache, must-revalidate, max-age=0",
  );
  return response;
}

function failure(request: NextRequest, path: string, reason: string): NextResponse {
  return redirectWith(request, path, { github: "error", reason });
}

/** A corrupt ciphertext is treated as "no previous token", never as an error. */
function decryptAccessToken(
  config: GithubIntegrationConfig,
  userId: string,
  ciphertext: string,
): string | null {
  return decryptSecret(
    config.clientId,
    config.encryptionKey,
    ciphertext,
    `github-access-token:${userId}`,
  );
}

/**
 * The GitHub OAuth callback.
 *
 * ⚠️ THE MAVLY SESSION IS VERIFIED HERE even though this path is outside
 * `/api/`. The state row is consumed atomically and must belong to that same
 * user, so a callback URL cannot be replayed or attached to another account.
 *
 * ⚠️ THE TOKEN IS ENCRYPTED BEFORE IT IS STORED, and it is never returned to
 * the browser. The redirect tells the user that the connection succeeded and
 * nothing else.
 */
export async function GET(request: NextRequest) {
  const config = githubIntegrationConfig();
  /** `in`-narrowing: `strict: false` means `!config.ok` does not narrow here. */
  if ("reason" in config) {
    return failure(request, DEFAULT_RETURN, config.reason.toLowerCase());
  }

  const user = await getCurrentUser();
  if (!user) {
    const login = new URL("/login", request.nextUrl.origin);
    login.searchParams.set("error", "session_expired");
    const response = NextResponse.redirect(login, 303);
    response.headers.set("cache-control", "private, no-store, max-age=0");
    return response;
  }

  const state = request.nextUrl.searchParams.get("state");
  if (!state || state.length > 256) {
    return failure(request, DEFAULT_RETURN, "invalid_state");
  }

  const consumed = await consumeOAuthState(
    user.id,
    sha256Base64Url(state),
    config.config,
  );
  if (isGithubStoreFailure(consumed)) {
    return failure(request, DEFAULT_RETURN, consumed.code);
  }

  const returnTo = safeReturnTo(consumed.data.returnTo) ?? DEFAULT_RETURN;

  if (request.nextUrl.searchParams.get("error")) {
    return failure(request, returnTo, "access_denied");
  }

  const code = request.nextUrl.searchParams.get("code");
  if (!code || code.length > 4096) {
    return failure(request, returnTo, "missing_code");
  }

  const exchanged = await exchangeAuthorizationCode(
    config.config,
    code,
    consumed.data.codeVerifier,
  );
  if (isGithubFailure(exchanged)) {
    return failure(request, returnTo, "exchange_failed");
  }

  /**
   * The account the token acts as. A token that cannot read its own profile is
   * not usable for anything here, so it is NOT stored. In particular, a
   * transient GitHub failure must not replace an existing working connection
   * with one that has no identity metadata and then revoke the old token.
   */
  const viewer = await getViewer(exchanged.data.accessToken);
  if (!viewer.ok) {
    return failure(request, returnTo, "profile_unavailable");
  }
  const account = { id: viewer.data.id, login: viewer.data.login };

  const previous = await getConnection(user.id);
  if (isGithubStoreFailure(previous)) {
    return failure(request, returnTo, "storage_failed");
  }
  const previousToken = previous.data
    ? decryptAccessToken(
        config.config,
        user.id,
        previous.data.access_token_ciphertext,
      )
    : null;

  const saved = await saveConnection(user.id, exchanged.data, account, config.config);
  if (isGithubStoreFailure(saved)) {
    return failure(request, returnTo, "storage_failed");
  }

  /**
   * Best effort: revoke the token this connection replaces. Re-read first so
   * two concurrent callbacks cannot revoke each other's newly stored token;
   * only the callback whose token is still current may revoke the old one.
   */
  if (previousToken && previousToken !== exchanged.data.accessToken) {
    const current = await getConnection(user.id);
    const currentToken =
      !isGithubStoreFailure(current) && current.data
        ? decryptAccessToken(
            config.config,
            user.id,
            current.data.access_token_ciphertext,
          )
        : null;
    if (currentToken === exchanged.data.accessToken) {
      await revokeAccessToken(config.config, previousToken);
    }
  }

  return redirectWith(request, returnTo, { github: "connected" });
}
