import Link from "next/link";
import { redirect } from "next/navigation";

import { getCurrentUser } from "@/lib/supabase/server";
import { githubIntegrationConfig } from "@/lib/integrations/github/config";
import { verifyInstallState } from "@/lib/integrations/github/install";
import { reconcileUserInstallations } from "@/lib/integrations/github/webhook";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Outcome =
  | { kind: "success"; returnTo: string; installations: number }
  | { kind: "cancelled"; returnTo: string }
  | { kind: "error"; message: string; returnTo: string };

/**
 * GitHub App post-installation Setup URL.
 *
 * ⚠️ `installation_id` and `setup_action` in the query string are NEVER treated
 * as proof. The session is verified, the signed state is verified, and the
 * installation is re-read from GitHub's authenticated API before success is
 * reported. A missing or stale installation is an honest error, not a 404.
 */
export default async function GithubAppSetupPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const first = (value: string | string[] | undefined) =>
    Array.isArray(value) ? value[0] : value;
  const state = first(params.state);
  const setupAction = first(params.setup_action);
  const returnTo = (state && verifyInstallStateOrFallback(state)) || "/dashboard";

  const user = await getCurrentUser();
  if (!user) {
    const login = new URL("/login", "http://localhost");
    login.searchParams.set("error", "session_expired");
    login.searchParams.set("next", "/github/github-app-setup");
    redirect(login.pathname + login.search);
  }

  const config = githubIntegrationConfig();
  let outcome: Outcome;
  if ("reason" in config) {
    outcome = { kind: "error", message: "GitHub integration is not configured.", returnTo };
  } else if (setupAction === "cancelled") {
    outcome = { kind: "cancelled", returnTo };
  } else {
    const reconciled = await reconcileUserInstallations(user.id, config.config);
    outcome = "code" in reconciled
      ? { kind: "error", message: "GitHub installation could not be verified yet.", returnTo }
      : { kind: "success", returnTo, installations: reconciled.installations };
  }

  return (
    <main className="mx-auto flex min-h-[60vh] max-w-lg flex-col items-center justify-center gap-4 px-6 text-center">
      <h1 className="text-2xl font-semibold">
        {outcome.kind === "success"
          ? "GitHub App installed"
          : outcome.kind === "cancelled"
            ? "Installation cancelled"
            : "Installation could not be verified"}
      </h1>
      <p className="text-muted-foreground text-sm">
        {outcome.kind === "success"
          ? `Mavly found ${outcome.installations} accessible installation${outcome.installations === 1 ? "" : "s"}. You can now connect a repository from your project.`
          : outcome.kind === "cancelled"
            ? "Nothing changed in your Mavly account. You can retry whenever you are ready."
            : `${outcome.message} Your project and files are unchanged.`}
      </p>
      <Link
        href={outcome.returnTo}
        className="bg-primary text-primary-foreground rounded-md px-4 py-2 text-sm font-medium"
      >
        Return to workspace
      </Link>
    </main>
  );
}

function verifyInstallStateOrFallback(state: string): string | null {
  const config = githubIntegrationConfig();
  if ("reason" in config) return null;
  return verifyInstallState(config.config, state);
}
