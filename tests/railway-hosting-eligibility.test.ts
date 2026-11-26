import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  railwayProjectEligibility,
  readRailwayConfig,
} from "../src/lib/hosting/railway/config";

/**
 * ═══ RAILWAY CUSTOMER HOSTING ELIGIBILITY ═══════════════════════════════════
 *
 * Static and pure contracts only. No provider call, SQL, or deployment is made.
 * These pin the replacement for the obsolete per-project hosting cohort: one
 * explicit operator switch, an optional canary restriction, and precise errors.
 */

/**
 * A plain string map, not `NodeJS.ProcessEnv`: Next augments `ProcessEnv` with a
 * required `NODE_ENV`, so a literal of only Railway variables does not type-check.
 * `NODE_ENV` is supplied here for the same reason.
 */
function env(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    MAVLY_RAILWAY_HOSTING_ENABLED: "true",
    RAILWAY_API_TOKEN: "token-not-used",
    RAILWAY_WORKSPACE_ID: "workspace-not-used",
    ...overrides,
    /** After the spread so it keeps its exact literal type (`ProcessEnv` requires it). */
    NODE_ENV: "test",
  };
}

function source(relative: string): string {
  return readFileSync(new URL(relative, import.meta.url), "utf8");
}

test("an empty project list means every eligible owned project may publish", () => {
  for (const value of [undefined, "", "   "]) {
    const config = readRailwayConfig(env({ MAVLY_RAILWAY_PROJECTS: value }));
    assert.equal(config.problem, null);
    assert.equal(config.restriction, null);

    const eligibility = railwayProjectEligibility("brand-new-project", env({ MAVLY_RAILWAY_PROJECTS: value }));
    assert.equal(eligibility.eligible, true);
  }
});

test("a non-empty list is an optional canary restriction, not a wildcard", () => {
  const restricted = railwayProjectEligibility(
    "other-project",
    env({ MAVLY_RAILWAY_PROJECTS: "canary-one, canary-two" }),
  );
  assert.equal(restricted.eligible, false);
  if (restricted.eligible === false) {
    assert.equal(restricted.code, "RAILWAY_PROJECT_RESTRICTED");
    assert.equal(restricted.status, 503);
    assert.match(restricted.error, /MAVLY_RAILWAY_PROJECTS/);
  }

  const included = railwayProjectEligibility(
    "  CANARY-ONE ",
    env({ MAVLY_RAILWAY_PROJECTS: "canary-one, canary-two" }),
  );
  assert.equal(included.eligible, true);
});

test("a wildcard or malformed list fails closed with a precise configuration code", () => {
  for (const value of ["*", "project one", "bad/id", "ok,,"]) {
    const config = readRailwayConfig(env({ MAVLY_RAILWAY_PROJECTS: value }));
    assert.equal(config.problem, "invalid_restriction");

    const eligibility = railwayProjectEligibility("any-project", env({ MAVLY_RAILWAY_PROJECTS: value }));
    assert.equal(eligibility.eligible, false);
    if (eligibility.eligible === false) {
      assert.equal(eligibility.code, "RAILWAY_CONFIGURATION_ERROR");
      assert.match(eligibility.error, /MAVLY_RAILWAY_PROJECTS/);
    }
  }
});

test("missing operator prerequisites name the exact server variable", () => {
  const disabled = railwayProjectEligibility(
    "any-project",
    env({ MAVLY_RAILWAY_HOSTING_ENABLED: "false" }),
  );
  assert.equal(disabled.eligible, false);
  if (disabled.eligible === false) {
    assert.equal(disabled.code, "RAILWAY_HOSTING_DISABLED");
    assert.match(disabled.error, /MAVLY_RAILWAY_HOSTING_ENABLED/);
  }

  const noToken = railwayProjectEligibility(
    "any-project",
    env({ RAILWAY_API_TOKEN: "" }),
  );
  assert.equal(noToken.eligible, false);
  if (noToken.eligible === false) {
    assert.equal(noToken.code, "RAILWAY_CONFIGURATION_ERROR");
    assert.match(noToken.error, /RAILWAY_API_TOKEN/);
  }

  const noWorkspace = railwayProjectEligibility(
    "any-project",
    env({ RAILWAY_WORKSPACE_ID: "   " }),
  );
  assert.equal(noWorkspace.eligible, false);
  if (noWorkspace.eligible === false) {
    assert.match(noWorkspace.error, /RAILWAY_WORKSPACE_ID/);
  }
});

test("the publish dispatcher no longer refuses a project for an obsolete cohort", () => {
  const dispatcher = source("../src/lib/deployments/service.ts");
  assert.doesNotMatch(dispatcher, /not in the configured Railway hosting cohort/);
  assert.match(dispatcher, /railwayProjectEligibility\(projectId\)/);
  // An existing Railway mapping always stays on the Railway contract.
  assert.match(
    dispatcher,
    /deploymentBeforePublish\.data\?\.provider === "railway"[\s\S]*publishRailwayProject/,
  );

  const hosting = source("../src/lib/hosting/customer-hosting/service.ts");
  assert.doesNotMatch(hosting, /not in the Railway hosting cohort/);
  assert.match(hosting, /railwayProjectEligibility\(projectId\)/);
});
