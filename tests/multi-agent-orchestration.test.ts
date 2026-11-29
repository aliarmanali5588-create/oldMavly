import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  approvalExpiry,
  approvalRejectionReason,
  isDeploymentTarget,
  proposalView,
  type DeploymentProposalRow,
} from "../src/lib/orchestration/approval";
import {
  DEPLOYMENT_APPROVAL_REQUIRED_ENV,
  DEPLOYMENT_APPROVAL_TTL_ENV,
  deploymentApprovalRequiredFor,
  parseDeploymentApprovalConfig,
} from "../src/lib/orchestration/config";
import { securityReview } from "../src/lib/orchestration/security";

const NOW = Date.parse("2026-03-01T00:00:00.000Z");
const MIGRATION_29 = readFileSync(
  new URL("../supabase/migrations/29_multi_agent_orchestration.sql", import.meta.url),
  "utf8",
);
const RUN_AGENT = readFileSync(
  new URL("../src/lib/mavly/run-agent.ts", import.meta.url),
  "utf8",
);
const WORKSPACE = readFileSync(
  new URL("../src/components/workspace/v2/ProjectWorkflowPanel.tsx", import.meta.url),
  "utf8",
);

function proposal(overrides: Partial<DeploymentProposalRow> = {}): DeploymentProposalRow {
  return {
    id: "proposal-1",
    project_id: "demo-project",
    user_id: "user-1",
    workflow_id: null,
    run_id: "run-1",
    target: "static",
    snapshot_id: "snapshot-1",
    source_hash: "a".repeat(64),
    runtime_profile: null,
    verification_id: null,
    status: "approved",
    summary: {},
    approved_by: "user-1",
    approved_at: new Date(NOW - 1_000).toISOString(),
    expires_at: new Date(NOW + 60_000).toISOString(),
    consumed_at: null,
    revoked_at: null,
    created_at: new Date(NOW - 2_000).toISOString(),
    ...overrides,
  };
}

test("the deployment approval gate keeps explicit and legacy cohort protection", () => {
  assert.equal(deploymentApprovalRequiredFor("demo-project", {}), false);
  assert.equal(
    deploymentApprovalRequiredFor("demo-project", {
      [DEPLOYMENT_APPROVAL_REQUIRED_ENV]: "true",
    }),
    true,
  );
  assert.equal(
    deploymentApprovalRequiredFor("demo-project", {
      MAVLY_MULTI_AGENT_ENABLED: "true",
      MAVLY_MULTI_AGENT_PROJECTS: "demo-project",
      VERCEL_ENV: "production",
      NODE_ENV: "production",
      SUPABASE_SERVICE_ROLE_KEY: "configured",
      NEXT_PUBLIC_SUPABASE_URL: "https://example.supabase.co",
      OPENROUTER_API_KEY: "configured",
    }),
    true,
  );
  assert.equal(
    deploymentApprovalRequiredFor("other-project", {
      MAVLY_MULTI_AGENT_ENABLED: "true",
      MAVLY_MULTI_AGENT_PROJECTS: "demo-project",
      VERCEL_ENV: "production",
      NODE_ENV: "production",
      SUPABASE_SERVICE_ROLE_KEY: "configured",
      NEXT_PUBLIC_SUPABASE_URL: "https://example.supabase.co",
      OPENROUTER_API_KEY: "configured",
    }),
    false,
  );
  assert.equal(
    deploymentApprovalRequiredFor("demo-project", {
      MAVLY_MULTI_AGENT_ENABLED: "true",
      MAVLY_MULTI_AGENT_PROJECTS: "*",
      VERCEL_ENV: "production",
      NODE_ENV: "production",
      SUPABASE_SERVICE_ROLE_KEY: "configured",
      NEXT_PUBLIC_SUPABASE_URL: "https://example.supabase.co",
      OPENROUTER_API_KEY: "configured",
    }),
    false,
  );
  assert.equal(
    deploymentApprovalRequiredFor("demo-project", {
      MAVLY_MULTI_AGENT_PROJECTS: "demo-project",
      VERCEL_ENV: "production",
      NODE_ENV: "production",
      SUPABASE_SERVICE_ROLE_KEY: "configured",
      NEXT_PUBLIC_SUPABASE_URL: "https://example.supabase.co",
      OPENROUTER_API_KEY: "configured",
    }),
    false,
  );
});

test("approval config bounds TTL and ignores unrelated orchestration flags", () => {
  const disabled = parseDeploymentApprovalConfig({});
  assert.equal(disabled.required, false);
  assert.equal(disabled.ttlMinutes, 60);
  assert.deepEqual(
    parseDeploymentApprovalConfig({
      [DEPLOYMENT_APPROVAL_REQUIRED_ENV]: "on",
      [DEPLOYMENT_APPROVAL_TTL_ENV]: "99999",
      MAVLY_MULTI_AGENT_ENABLED: "true",
    }),
    { required: true, ttlMinutes: 1_440 },
  );
  assert.equal(
    parseDeploymentApprovalConfig({ [DEPLOYMENT_APPROVAL_TTL_ENV]: "invalid" }).ttlMinutes,
    60,
  );
});

test("approval expiry has a bounded minimum and maximum", () => {
  assert.equal(
    Date.parse(approvalExpiry(NOW, 1)) - NOW,
    5 * 60_000,
  );
  assert.equal(
    Date.parse(approvalExpiry(NOW, 99_999)) - NOW,
    1_440 * 60_000,
  );
});

test("an approval is valid only for the exact project, target, snapshot and source", () => {
  const expected = {
    projectId: "demo-project",
    target: "static" as const,
    snapshotId: "snapshot-1",
    sourceHash: "a".repeat(64),
  };
  assert.equal(approvalRejectionReason(proposal(), expected, NOW), null);
  assert.match(
    approvalRejectionReason(proposal({ project_id: "other-project" }), expected, NOW) ?? "",
    /different project/,
  );
  assert.match(
    approvalRejectionReason(proposal({ target: "fullstack" }), expected, NOW) ?? "",
    /different deployment target/,
  );
  assert.match(
    approvalRejectionReason(proposal({ snapshot_id: "snapshot-2" }), expected, NOW) ?? "",
    /different source snapshot/,
  );
  assert.match(
    approvalRejectionReason(proposal({ source_hash: "b".repeat(64) }), expected, NOW) ?? "",
    /source changed/,
  );
  assert.match(
    approvalRejectionReason(proposal({ status: "proposed", approved_at: null, approved_by: null }), expected, NOW) ?? "",
    /not been approved/,
  );
  assert.match(
    approvalRejectionReason(proposal({ expires_at: new Date(NOW).toISOString() }), expected, NOW) ?? "",
    /expired/,
  );
  assert.match(
    approvalRejectionReason(proposal({ consumed_at: new Date(NOW).toISOString() }), expected, NOW) ?? "",
    /already used/,
  );
  assert.match(
    approvalRejectionReason(proposal({ status: "revoked" }), expected, NOW) ?? "",
    /revoked/,
  );
});

test("proposal projection and target validation preserve terminal lifecycle states", () => {
  assert.equal(isDeploymentTarget("static"), true);
  assert.equal(isDeploymentTarget("fullstack"), true);
  assert.equal(isDeploymentTarget("railway"), false);
  assert.equal(proposalView(proposal({ expires_at: new Date(NOW - 1).toISOString() }), NOW).status, "expired");
  assert.equal(
    proposalView(proposal({ status: "consumed", consumed_at: new Date(NOW - 1).toISOString() }), NOW).status,
    "consumed",
  );
});

test("the deterministic security review blocks exposed credentials without recording values", () => {
  const secret = `sk-or-v1-${"A".repeat(40)}`;
  const review = securityReview([
    {
      path: "app/page.tsx",
      content: `"use client";\nconst key = "${secret}";`,
    },
  ]);
  assert.equal(review.verification.status, "failed");
  assert.ok(review.findings.some((finding) => finding.severity === "critical"));
  assert.equal(JSON.stringify(review).includes(secret), false);
});

test("historical orchestration migration retains the owner approval consume gate", () => {
  assert.match(MIGRATION_29, /create table if not exists public\.deployment_proposals/);
  assert.match(MIGRATION_29, /alter table public\.deployment_proposals enable row level security/);
  assert.match(MIGRATION_29, /create or replace function public\.consume_deployment_approval/);
  assert.match(MIGRATION_29, /revoke all on function public\.consume_deployment_approval/);
  assert.match(MIGRATION_29, /grant execute on function public\.consume_deployment_approval[\s\S]*?to authenticated/);
});

test("unified generation keeps deterministic security review and the approval UI is distinct from history", () => {
  assert.match(RUN_AGENT, /securityReview\(/);
  assert.match(RUN_AGENT, /role: event\.role \?\? "engineering"/);
  assert.match(WORKSPACE, /Deployment approval/);
  assert.match(WORKSPACE, /Historical specialist workflow/);
  assert.doesNotMatch(RUN_AGENT, /runMultiAgentWorkflow|runAgentWorkflow/);
});

test("successful runs reconcile historical workflows only after the run is complete", () => {
  const completeStart = RUN_AGENT.indexOf("async function complete(");
  const failureStart = RUN_AGENT.indexOf("async function fail(", completeStart);
  assert.notEqual(completeStart, -1);
  assert.notEqual(failureStart, -1);

  const complete = RUN_AGENT.slice(completeStart, failureStart);
  const runTerminalWrite = complete.indexOf('finishRun(\n    input.runId,\n    "done"');
  const workflowClose = complete.indexOf("reconcileWorkflowOutcome(input, guard)");
  assert.notEqual(runTerminalWrite, -1);
  assert.notEqual(workflowClose, -1);
  assert.ok(runTerminalWrite < workflowClose);
  assert.doesNotMatch(RUN_AGENT, /failWorkflowForRun\(/);
});
