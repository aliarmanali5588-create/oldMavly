import { test } from "node:test";
import assert from "node:assert/strict";

import {
  DEPLOYMENT_STATES,
  IN_FLIGHT_STATES,
  TERMINAL_STATES,
  canTransitionDeployment,
  decideTransition,
  deploymentProgress,
  deploymentStage,
  isDeploymentState,
  isInFlightState,
  isTerminalState,
  reconcileState,
  stateFromHostingLifecycle,
} from "../src/lib/deployment/deployment-state-machine";
import {
  RAILWAY_CAPABILITIES,
  capabilityRefusal,
  isCapabilityAvailable,
  isCapabilityConditional,
  isProviderFailure,
  normalizeRailwayDeployment,
  normalizeRailwayState,
  providerFailure,
  providerOk,
} from "../src/lib/deployment/deployment-provider";

// ── The state set is closed and self-consistent ─────────────────────────────

test("every state is classified as exactly one of terminal or in-flight", () => {
  for (const state of DEPLOYMENT_STATES) {
    const terminal = isTerminalState(state);
    const inFlight = isInFlightState(state);
    assert.equal(
      terminal !== inFlight,
      true,
      `${state} must be terminal XOR in-flight (terminal=${terminal}, inFlight=${inFlight})`,
    );
  }
  assert.equal(TERMINAL_STATES.length + IN_FLIGHT_STATES.length, DEPLOYMENT_STATES.length);
});

test("an unknown state string is refused rather than coerced", () => {
  assert.equal(isDeploymentState("active"), true);
  assert.equal(isDeploymentState("ACTIVE"), false);
  assert.equal(isDeploymentState("deployed"), false);
  assert.equal(isDeploymentState(null), false);
  assert.equal(isDeploymentState(42), false);
});

// ── Transitions ─────────────────────────────────────────────────────────────

test("the happy path walks queued to active without skipping verification", () => {
  const path = ["queued", "preparing", "building", "deploying", "health_check", "active"] as const;
  for (let index = 0; index < path.length - 1; index += 1) {
    const decision = decideTransition(path[index], path[index + 1]);
    assert.equal(decision.ok, true, `${path[index]} -> ${path[index + 1]} must be allowed`);
  }
});

test("a deployment cannot jump from building straight to active", () => {
  // The whole point of the state machine: a build is not a running application.
  assert.equal(canTransitionDeployment("building", "active"), false);
  assert.equal(canTransitionDeployment("preparing", "active"), false);
  assert.equal(canTransitionDeployment("queued", "active"), false);
  /**
   * `deploying -> active` IS legal, and deliberately so: by the time the attempt
   * reaches `deploying`, routing, certificate and the HTTPS probe may already have
   * passed, and the worker's next write is the promotion. The edge that must never
   * exist is a build or a queue jumping straight to active.
   */
  assert.equal(canTransitionDeployment("deploying", "active"), true);
});

test("a terminal state does not silently reopen", () => {
  assert.equal(canTransitionDeployment("active", "building"), false);
  assert.equal(canTransitionDeployment("failed", "deploying"), false);
  assert.equal(canTransitionDeployment("removed", "active"), false);
});

test("a refusal carries a reason, never a bare false", () => {
  const decision = decideTransition("active", "building");
  assert.equal(decision.ok, false);
  if (decision.ok === false) {
    assert.equal(typeof decision.reason, "string");
    assert.ok(decision.reason.length > 0);
  }
});

test("rollback is reachable from active and cannot land without a verified result", () => {
  assert.equal(canTransitionDeployment("active", "rolling_back"), true);
  // A rollback ends in a verified restore or a failure — never a silent success.
  assert.equal(canTransitionDeployment("rolling_back", "rolled_back"), true);
  assert.equal(canTransitionDeployment("rolling_back", "failed"), true);
  // It cannot skip straight back to `active` as if nothing had been restored.
  assert.equal(canTransitionDeployment("rolling_back", "health_check"), false);
  // And a rolled-back deployment must be re-verified before serving again.
  assert.equal(canTransitionDeployment("rolled_back", "active"), true);
});

test("progress is monotonic along the happy path and bounded", () => {
  const path = ["queued", "preparing", "building", "deploying", "health_check", "active"] as const;
  let previous = -1;
  for (const state of path) {
    const progress = deploymentProgress(state);
    assert.ok(progress >= 0 && progress <= 100, `${state} progress must be 0-100`);
    assert.ok(progress >= previous, `${state} progress must not go backwards`);
    previous = progress;
  }
  assert.equal(deploymentProgress("active"), 100);
});

test("every state maps to a stage", () => {
  for (const state of DEPLOYMENT_STATES) {
    const stage = deploymentStage(state);
    assert.equal(typeof stage, "string");
    assert.ok(stage.length > 0);
  }
});

// ── The lifecycle bridge ────────────────────────────────────────────────────

test("ready maps to active and nothing else does", () => {
  assert.equal(stateFromHostingLifecycle("ready"), "active");
  for (const lifecycle of [
    "queued",
    "provisioning",
    "preparing_source",
    "committing_source",
    "creating_service",
    "building",
    "deploying",
    "configuring_domain",
    "verifying_dns",
    "issuing_certificate",
    "verifying_site",
    "failed",
    "cancelling",
    "cancelled",
    "deleting",
    "deleted",
  ]) {
    assert.notEqual(
      stateFromHostingLifecycle(lifecycle),
      "active",
      `${lifecycle} must not map to active`,
    );
  }
});

test("an unrecognized lifecycle is in-flight, never success", () => {
  const state = stateFromHostingLifecycle("some_future_phase");
  assert.equal(isInFlightState(state), true);
  assert.notEqual(state, "active");
});

test("verifying_site is health_check, not active", () => {
  assert.equal(stateFromHostingLifecycle("verifying_site"), "health_check");
});

// ── Reconciliation ──────────────────────────────────────────────────────────

test("a stale provider read does not reopen a finished deployment", () => {
  const result = reconcileState("active", "building");
  assert.equal(result.next, "active");
  assert.equal(result.changed, false);
  assert.notEqual(result.note, null);
});

test("a terminal failure is always believed", () => {
  const result = reconcileState("active", "failed");
  assert.equal(result.next, "failed");
  assert.equal(result.changed, true);
});

test("reconciliation never advances past an invalid transition", () => {
  const result = reconcileState("building", "active");
  assert.equal(result.next, "building");
  assert.equal(result.changed, false);
});

test("an identical observation is a no-op", () => {
  const result = reconcileState("deploying", "deploying");
  assert.equal(result.changed, false);
  assert.equal(result.note, null);
});

// ── Provider normalization ──────────────────────────────────────────────────

test("provider SUCCESS is NOT Mavly active, and unknown statuses never are either", () => {
  /**
   * ⚠️ THE MOST IMPORTANT ASSERTION IN THIS FILE. Railway reporting SUCCESS means
   * the image deployed. It does NOT mean DNS is valid, the certificate is issued or
   * the application answers over HTTPS. Only the fenced worker's
   * `evaluateHostingLifecycle` may write `ready`, which is what maps to `active`.
   */
  assert.equal(normalizeRailwayState("SUCCESS"), "deploying");
  assert.notEqual(normalizeRailwayState("SUCCESS"), "active");

  assert.equal(normalizeRailwayState("FAILED"), "failed");
  assert.equal(normalizeRailwayState("CRASHED"), "failed");
  assert.equal(normalizeRailwayState("BUILDING"), "building");
  assert.equal(normalizeRailwayState("DEPLOYING"), "deploying");
  assert.equal(normalizeRailwayState("QUEUED"), "queued");
  assert.equal(normalizeRailwayState("SLEEPING"), "stopped");
  assert.equal(normalizeRailwayState("REMOVED"), "removed");
  assert.equal(normalizeRailwayState("SKIPPED"), "cancelled");

  // An unknown status is in-flight, never success.
  assert.equal(normalizeRailwayState("SOMETHING_NEW"), "deploying");
  assert.equal(normalizeRailwayState(null), "deploying");
});

test("a normalized deployment keeps the provider's raw status for diagnostics", () => {
  const normalized = normalizeRailwayDeployment({
    id: "dep-1",
    status: "SUCCESS",
    url: "https://example.up.railway.app",
    createdAt: "2026-11-30T10:00:00.000Z",
    canRedeploy: true,
    canRollback: false,
  } as never);
  assert.equal(normalized.providerDeploymentId, "dep-1");
  // Provider success stays `deploying`; the raw status is preserved so the worker
  // can decide, and so a diagnostic never has to guess what Railway said.
  assert.equal(normalized.state, "deploying");
  assert.equal(normalized.providerStatus, "SUCCESS");
  assert.equal(normalized.canRollback, false);
});

test("a provider failure is distinguishable from a successful empty result", () => {
  const failure = providerFailure("PROVIDER_UNAVAILABLE", "Railway is unreachable.", 503);
  const success = providerOk([]);
  assert.equal(isProviderFailure(failure), true);
  assert.equal(isProviderFailure(success), false);
});

// ── Capabilities are honest ─────────────────────────────────────────────────

test("Railway does not claim a provider-native health check", () => {
  assert.equal(RAILWAY_CAPABILITIES.health.providerNative.state, "unsupported");
  assert.equal(isCapabilityAvailable(RAILWAY_CAPABILITIES.health.providerNative), false);
  assert.equal(isCapabilityAvailable(RAILWAY_CAPABILITIES.health.httpProbe), true);
});

test("Railway does not claim per-deployment cost", () => {
  assert.equal(RAILWAY_CAPABILITIES.usage.cost.state, "unsupported");
});

test("rollback is conditional, not unconditionally supported", () => {
  assert.equal(isCapabilityConditional(RAILWAY_CAPABILITIES.rollback), true);
  assert.equal(isCapabilityAvailable(RAILWAY_CAPABILITIES.rollback), false);
});

test("every unsupported or conditional capability explains itself", () => {
  const capabilities = [
    RAILWAY_CAPABILITIES.provision,
    RAILWAY_CAPABILITIES.deploy,
    RAILWAY_CAPABILITIES.redeploy,
    RAILWAY_CAPABILITIES.restart,
    RAILWAY_CAPABILITIES.rollback,
    RAILWAY_CAPABILITIES.cancel,
    RAILWAY_CAPABILITIES.stop,
    RAILWAY_CAPABILITIES.logs.build,
    RAILWAY_CAPABILITIES.logs.runtime,
    RAILWAY_CAPABILITIES.logs.http,
    RAILWAY_CAPABILITIES.environments.create,
    RAILWAY_CAPABILITIES.environments.delete,
    RAILWAY_CAPABILITIES.domains.custom,
    RAILWAY_CAPABILITIES.domains.dnsRecords,
    RAILWAY_CAPABILITIES.domains.certificate,
    RAILWAY_CAPABILITIES.health.providerNative,
    RAILWAY_CAPABILITIES.health.httpProbe,
    RAILWAY_CAPABILITIES.usage.cost,
    RAILWAY_CAPABILITIES.usage.limits,
    RAILWAY_CAPABILITIES.stagedVariables,
  ];
  for (const capability of capabilities) {
    if (capability.state === "supported") continue;
    assert.equal(typeof capability.reason, "string");
    assert.ok((capability.reason ?? "").length > 10, "a reason must say something real");
  }
});

test("capabilityRefusal prefers the provider's own reason over the fallback", () => {
  const refusal = capabilityRefusal(
    RAILWAY_CAPABILITIES.health.providerNative,
    "fallback text",
  );
  assert.match(refusal, /health-check resource/i);
  // A supported capability has no reason, so the caller's fallback is used.
  assert.equal(capabilityRefusal(RAILWAY_CAPABILITIES.deploy, "fallback text"), "fallback text");
});
