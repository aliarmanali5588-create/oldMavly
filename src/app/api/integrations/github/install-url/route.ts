import type { NextRequest } from "next/server";

import {
  apiData,
  apiError,
  isAuthFailure,
  isConfigFailure,
  requireGithubConfig,
  requireGithubUser,
} from "@/lib/integrations/github/http";
import { buildInstallUrl } from "@/lib/integrations/github/install";

export const runtime = "nodejs";

/** GET — the official GitHub App install URL for a signed local return path. */
export async function GET(request: NextRequest) {
  const auth = await requireGithubUser();
  if (isAuthFailure(auth)) return auth.response;
  const config = requireGithubConfig();
  if (isConfigFailure(config)) return config.response;

  const built = buildInstallUrl(
    config.config,
    request.nextUrl.searchParams.get("returnTo"),
  );
  if ("code" in built) {
    return apiError(
      "GITHUB_INSTALL_UNAVAILABLE",
      built.code === "APP_SLUG_MISSING" || built.code === "APP_SLUG_INVALID"
        ? "GitHub App installation is not configured for this deployment."
        : "Invalid return location.",
      503,
    );
  }
  return apiData({ authorizationUrl: built.authorizationUrl });
}
