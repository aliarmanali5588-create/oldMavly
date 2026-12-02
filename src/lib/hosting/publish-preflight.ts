/**
 * ═══ PUBLISH PREFLIGHT — NAME EVERY BLOCKER BEFORE THE CLICK ════════════════
 *
 * "One click publish" was a promise the product could not keep, and the reason
 * was invisible: the publish route answered with a single 503 after the click,
 * naming whichever prerequisite it happened to check first. A user who built a
 * perfect site had no way to know whether the blocker was an operator switch, a
 * missing migration, a GitHub connection, or their own project.
 *
 * This module answers the whole question at once, before the click, and separates
 * the two kinds of blocker that a user experiences completely differently:
 *
 *   · `operator` — a server-side switch, secret, migration or integration Mavly
 *     itself must configure. The user cannot fix it and must not be blamed for it.
 *   · `user` — something the user can act on (connect GitHub, choose a domain).
 *
 * ⚠️ IT IS A REPORT, NOT AN AUTHORIZATION. `publishProject` still proves
 * ownership, eligibility, runtime support and admission on its own. A preflight
 * that says `ready: true` never grants anything.
 *
 * Pure: the caller supplies the facts, so this is unit-testable without a
 * database, a provider or an environment.
 */

export type PublishBlockerOwner = "operator" | "user" | "project";

export interface PublishBlocker {
  code: string;
  /** Which party can actually clear it. */
  owner: PublishBlockerOwner;
  /** One sentence a user can read without knowing Mavly's internals. */
  message: string;
  /** What to do about it, in the operator's or the user's own terms. */
  action: string;
}

export interface PublishPreflightInput {
  /** The project has at least one generated, publishable file. */
  hasPublishableFiles: boolean;
  /** `MAVLY_RAILWAY_HOSTING_ENABLED` and its two server-only secrets. */
  railwayConfigured: boolean;
  /** The hosting schema marker (72 hardened by 76), or null when unreadable. */
  hostingSchemaVersion: number | null;
  /** The GitHub App integration is configured server-side. */
  githubConfigured: boolean;
  /** This user has a usable GitHub connection. */
  githubConnected: boolean;
  /** The project has a deployable runtime for customer hosting. */
  runtimeDeployable: boolean;
  /** The project references a direct DATABASE_URL. */
  directDatabaseReference: boolean;
}

export interface PublishPreflightResult {
  ready: boolean;
  /** Every blocker found, operator blockers first. */
  blockers: PublishBlocker[];
  /** True when the only remaining blockers are Mavly's to clear. */
  blockedByOperator: boolean;
}

const REQUIRED_HOSTING_SCHEMA = 76;

export function publishPreflight(input: PublishPreflightInput): PublishPreflightResult {
  const blockers: PublishBlocker[] = [];

  if (!input.hasPublishableFiles) {
    blockers.push({
      code: "NOTHING_TO_PUBLISH",
      owner: "project",
      message: "This project has no generated website to publish yet.",
      action: "Finish a generation run, then publish.",
    });
  }

  if (!input.railwayConfigured) {
    blockers.push({
      code: "RAILWAY_HOSTING_DISABLED",
      owner: "operator",
      message: "Publishing is not enabled on this Mavly deployment yet.",
      action:
        "Set MAVLY_RAILWAY_HOSTING_ENABLED=1, RAILWAY_API_TOKEN and RAILWAY_WORKSPACE_ID on the server, then redeploy.",
    });
  }

  if (input.hostingSchemaVersion === null || input.hostingSchemaVersion < REQUIRED_HOSTING_SCHEMA) {
    blockers.push({
      code: "HOSTING_SCHEMA_REQUIRED",
      owner: "operator",
      message: "The hosting database schema is not installed on this deployment.",
      action: `Apply migrations 72 and ${REQUIRED_HOSTING_SCHEMA}, then retry the publish.`,
    });
  }

  if (!input.githubConfigured) {
    blockers.push({
      code: "GITHUB_NOT_CONFIGURED",
      owner: "operator",
      message: "The deployment source integration is not configured on this deployment.",
      action: "Configure the GitHub App credentials on the server; publishing commits the site to a private repository.",
    });
  } else if (!input.githubConnected) {
    blockers.push({
      code: "GITHUB_NOT_CONNECTED",
      owner: "user",
      message: "Connect GitHub so Mavly can store the deployment source for this site.",
      action: "Connect GitHub from the workspace, then publish again.",
    });
  }

  if (!input.runtimeDeployable) {
    blockers.push({
      code: "RUNTIME_NOT_DEPLOYABLE",
      owner: "project",
      message: "This project's runtime cannot be deployed as it stands.",
      action: "Regenerate the project so it has a runnable entry point, then publish.",
    });
  }

  if (input.directDatabaseReference) {
    blockers.push({
      code: "DIRECT_DATABASE_REFERENCE",
      owner: "project",
      message: "This project connects to a database directly, which customer hosting does not allow.",
      action: "Use the managed data gateway instead of a direct database connection.",
    });
  }

  const order: Record<PublishBlockerOwner, number> = { operator: 0, project: 1, user: 2 };
  blockers.sort((a, b) => order[a.owner] - order[b.owner]);

  return {
    ready: blockers.length === 0,
    blockers,
    blockedByOperator: blockers.length > 0 && blockers.every((blocker) => blocker.owner === "operator"),
  };
}

/**
 * The single sentence a user sees when publishing is blocked. It never blames the
 * user for an operator blocker, which is the failure the old single-503 path
 * produced.
 */
export function publishPreflightSummary(result: PublishPreflightResult): string {
  if (result.ready) return "This project is ready to publish.";
  const first = result.blockers[0];
  if (result.blockedByOperator) {
    /**
     * ⚠️ THE USER IS NEVER BLAMED FOR AN OPERATOR BLOCKER. The first message is
     * already a full sentence, so it is reused rather than wrapped in a second one
     * that would read as two sentences glued together.
     */
    return `${first.message} This is on Mavly's side, not yours — your site is saved and will publish once it is cleared.`;
  }
  return first.message;
}
