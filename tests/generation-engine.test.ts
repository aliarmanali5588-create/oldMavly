import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  ENGINE_CONTRACT_VERSION,
  buildEngineRequest,
  engineOutcomeIsSuccess,
  failureClassToStage,
  parseEngineResult,
  type EngineResultV1,
} from "../src/lib/generation-engine/contract";
import {
  ENGINE_MAX_FILE_BYTES,
  ENGINE_MAX_FILES,
  ENGINE_MAX_TOTAL_BYTES,
  ENGINE_MAX_WALL_CLOCK_MS,
  engineConfigView,
  isProjectInEngineCohort,
  parseEngineConfig,
} from "../src/lib/generation-engine/config";
import { evaluateEngineEligibility } from "../src/lib/generation-engine/eligibility";
import { decideEngineDispatch } from "../src/lib/generation-engine/dispatch";
import {
  submitEngineRun,
  waitForEngineRun,
} from "../src/lib/generation-engine/client";
import {
  parseRailwaySandboxConfig,
  railwayEgressIsEquivalent,
  railwaySandboxCapabilities,
} from "../src/lib/sandbox/railway-config";
import { emitGenerationEvent } from "../src/lib/observability/events";

const LIMITS = {
  maxFiles: ENGINE_MAX_FILES,
  maxFileBytes: ENGINE_MAX_FILE_BYTES,
  maxTotalBytes: ENGINE_MAX_TOTAL_BYTES,
  maxProviderAttempts: 24,
};

function baseConfig(env: Record<string, string | undefined> = {}) {
  return parseEngineConfig({
    MAVLY_GENERATION_ENGINE_ENABLED: "1",
    MAVLY_GENERATION_ENGINE_PROJECTS: "proj-one",
    MAVLY_GENERATION_ENGINE_URL: "https://engine.example.com",
    MAVLY_GENERATION_ENGINE_TOKEN: "x".repeat(40),
    ...env,
  });
}

function passingResult(overrides: Partial<EngineResultV1> = {}): EngineResultV1 {
  return {
    contractVersion: ENGINE_CONTRACT_VERSION,
    status: "completed",
    files: [{ path: "index.html", content: "<html></html>", bytes: 13 }],
    verification: {
      install: { status: "passed", detail: null, durationMs: 10 },
      build: { status: "passed", detail: null, durationMs: 20 },
      runtime: { status: "passed", detail: null, durationMs: 30 },
      health: { status: "passed", detail: null, durationMs: 40 },
    },
    usage: {
      providerRequests: 3,
      promptTokens: 100,
      completionTokens: 200,
      costUsd: 0.01,
      costKnown: true,
    },
    timing: {
      totalMs: 1000,
      initMs: 10,
      agentMs: 500,
      installMs: 50,
      buildMs: 100,
      runtimeMs: 40,
      healthMs: 10,
      cleanupMs: 5,
    },
    failure: null,
    cleanupScheduled: true,
    ...overrides,
  };
}

test("contract: a fully verified result is the only success", () => {
  assert.deepEqual(engineOutcomeIsSuccess(passingResult()), { success: true, reason: "ok" });
});

test("contract: a passing build without runtime/health is not success", () => {
  const result = passingResult();
  result.verification.runtime = { status: "not_run", detail: null, durationMs: null };
  assert.equal(engineOutcomeIsSuccess(result).success, false);
  assert.equal(engineOutcomeIsSuccess(result).reason, "runtime_not_passed");
});

test("contract: missing cleanup is a failure, never a warning", () => {
  assert.equal(
    engineOutcomeIsSuccess(passingResult({ cleanupScheduled: false })).reason,
    "cleanup_not_scheduled",
  );
});

test("contract: a reported failure overrides a completed status", () => {
  const result = passingResult({
    failure: { class: "build_failed", message: "build failed" },
  });
  assert.equal(engineOutcomeIsSuccess(result).reason, "failure_reported");
});

test("contract: a malformed result is refused, not partially accepted", () => {
  assert.equal(parseEngineResult({ contractVersion: "other" }, LIMITS), null);
  assert.equal(
    parseEngineResult({ ...passingResult(), verification: {} }, LIMITS),
    null,
  );
});

test("contract: completed results require every verification, cleanup, usage and safe file evidence", () => {
  const missingCost = passingResult();
  missingCost.usage.costKnown = false;
  assert.equal(parseEngineResult(missingCost, LIMITS), null);

  const unchecked = passingResult();
  unchecked.verification.health.status = "not_run";
  assert.equal(parseEngineResult(unchecked, LIMITS), null);

  const wrongBytes = passingResult();
  wrongBytes.files[0].bytes += 1;
  assert.equal(parseEngineResult(wrongBytes, LIMITS), null);

  const traversal = passingResult();
  traversal.files[0].path = "../outside.ts";
  assert.equal(parseEngineResult(traversal, LIMITS), null);
});

test("contract: terminal failures need a matching failure class", () => {
  const failed = passingResult({
    status: "failed",
    failure: { class: "build_failed", message: "The build failed." },
  });
  assert.equal(parseEngineResult(failed, LIMITS)?.status, "failed");

  const inconsistent = passingResult({
    status: "cancelled",
    failure: { class: "build_failed", message: "The build failed." },
  });
  assert.equal(parseEngineResult(inconsistent, LIMITS), null);
});

test("client: a timed-out submit is not retried", async () => {
  const originalFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async () => {
    requests += 1;
    throw Object.assign(new Error("timeout"), { name: "TimeoutError" });
  };
  try {
    const config = baseConfig();
    const request = buildEngineRequest({
      projectId: "proj-one",
      runId: "run-one",
      prompt: "Build a complete accessible website with a header, content and footer.",
      framework: "next-app-router",
      modelId: "deepseek/deepseek-v4.1-flash",
      limits: {
        maxWallClockMs: ENGINE_MAX_WALL_CLOCK_MS,
        maxProviderAttempts: 12,
        ...LIMITS,
      },
      idempotencyKey: "run-one",
    });
    const submitted = await submitEngineRun(config, request);
    assert.equal(submitted.ok, false);
    if (submitted.ok === false) assert.equal(submitted.code, "ENGINE_TIMEOUT");
    assert.equal(requests, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("client: polling returns pending at its deadline without resubmitting", async () => {
  const originalFetch = globalThis.fetch;
  let polls = 0;
  let sleeps = 0;
  let now = 0;
  globalThis.fetch = async () => {
    polls += 1;
    return new Response(
      JSON.stringify({
        contractVersion: ENGINE_CONTRACT_VERSION,
        runId: "ohb_test",
        status: "running",
        createdAt: new Date(0).toISOString(),
        startedAt: new Date(0).toISOString(),
        finishedAt: null,
        elapsedMs: null,
        result: null,
        failure: null,
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
  try {
    const config = baseConfig();
    const result = await waitForEngineRun({
      config,
      runId: "ohb_test",
      limits: { ...LIMITS },
      deadlineAt: 2_500,
      now: () => now,
      sleep: async (ms) => {
        sleeps += 1;
        now += ms;
      },
    });
    assert.equal(result.ok, true);
    if (result.ok === true) assert.equal(result.state, "pending");
    assert.equal(polls, 2);
    assert.equal(sleeps, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("contract: only transient infrastructure failures are retryable", () => {
  assert.equal(failureClassToStage("unavailable"), "retry_wait");
  assert.equal(failureClassToStage("agent_timeout"), "retry_wait");
  assert.equal(failureClassToStage("build_failed"), "failed");
  assert.equal(failureClassToStage("cancelled"), "cancelled");
});

test("contract: request builder is server-derived and versioned", () => {
  const request = buildEngineRequest({
    projectId: "proj-one",
    runId: "run-one",
    prompt: "a site",
    framework: "next-app-router",
    modelId: "deepseek/deepseek-v4.1-flash",
    limits: {
      maxWallClockMs: ENGINE_MAX_WALL_CLOCK_MS,
      maxProviderAttempts: 12,
      ...LIMITS,
    },
    idempotencyKey: "run-one",
  });
  assert.equal(request.contractVersion, ENGINE_CONTRACT_VERSION);
  assert.equal(request.model.provider, "openrouter");
});

test("config: all prerequisites are required together", () => {
  assert.equal(baseConfig().ready, true);
  assert.equal(baseConfig({ MAVLY_GENERATION_ENGINE_ENABLED: "0" }).ready, false);
  assert.equal(baseConfig({ MAVLY_GENERATION_ENGINE_PROJECTS: "" }).ready, false);
  const noToken = baseConfig({ MAVLY_GENERATION_ENGINE_TOKEN: "short" });
  assert.equal(noToken.ready, false);
  assert.ok(noToken.problems.includes("invalid_token"));
});

test("config: an empty cohort means no project, not every project", () => {
  const config = baseConfig({ MAVLY_GENERATION_ENGINE_PROJECTS: "" });
  assert.equal(isProjectInEngineCohort("proj-one", config), false);
});

test("config: diagnostics never carry the token", () => {
  const view = engineConfigView(baseConfig());
  assert.equal("token" in view, false);
});

test("eligibility: every refusal reason is explicit and the platform is the default", () => {
  const config = baseConfig();
  const dispatch = decideEngineDispatch(
    {
      projectId: "proj-two",
      projectType: "website",
      framework: "next-app-router",
      prompt: "build me a website",
    },
    config,
  );
  assert.equal(dispatch.route, "platform");

  const eligible = evaluateEngineEligibility(
    {
      projectId: "proj-one",
      projectType: "website",
      framework: "next-app-router",
      prompt: "build me a website",
    },
    config,
  );
  assert.equal(eligible.eligible, true);
});

test("eligibility: android and unsupported frameworks never route to the engine", () => {
  const config = baseConfig();
  const android = decideEngineDispatch(
    {
      projectId: "proj-one",
      projectType: "android",
      framework: "next-app-router",
      prompt: "build me an app",
    },
    config,
  );
  assert.equal(android.route, "platform");
  const unknown = decideEngineDispatch(
    {
      projectId: "proj-one",
      projectType: "website",
      framework: "sveltekit",
      prompt: "build me a website",
    },
    config,
  );
  assert.equal(unknown.route, "platform");
});

test("railway config: the egress gap is never reported as equivalent", () => {
  const capabilities = railwaySandboxCapabilities();
  assert.equal(capabilities.egressHostAllowlist, false);
  assert.equal(capabilities.egressDenyAll, false);
  assert.equal(railwayEgressIsEquivalent("allowlist"), false);
  assert.equal(railwayEgressIsEquivalent("deny-all"), false);
});

test("railway config: enablement requires an explicit egress acknowledgement", () => {
  const base = {
    MAVLY_RAILWAY_SANDBOX_ENABLED: "1",
    MAVLY_RAILWAY_SANDBOX_TOKEN: "r".repeat(40),
  };
  assert.equal(parseRailwaySandboxConfig(base).ready, false);
  const acknowledged = parseRailwaySandboxConfig({
    ...base,
    MAVLY_RAILWAY_SANDBOX_EGRESS_ACK: "1",
  });
  assert.equal(acknowledged.ready, true);
  assert.equal(acknowledged.securityEquivalent, false);
});

test("telemetry: engine stage fields survive the existing event pipeline", () => {
  const lines: string[] = [];
  const original = console.info;
  console.info = (message?: unknown) => {
    lines.push(String(message));
  };
  try {
    emitGenerationEvent("generation.stage_timing", {
      stage: "engine.build",
      durationMs: 1234,
      exitCode: 0,
      cleanupComplete: true,
      model: "deepseek/deepseek-v4.1-flash",
      providerRequests: 3,
      status: "passed",
      reason: "build_ok",
    });
  } finally {
    console.info = original;
  }

  const line = lines.find((entry) => entry.includes("engine.build"));
  assert.ok(line, "expected one engine.build stage_timing line");
  const body = JSON.parse(line.slice(line.indexOf("{"))) as Record<string, unknown>;
  assert.equal(body.exitCode, 0);
  assert.equal(body.cleanupComplete, true);
  assert.equal(body.model, "deepseek/deepseek-v4.1-flash");
  assert.equal(body.durationMs, 1234);
  assert.equal(body.providerRequests, 3);
  assert.equal(body.stage, "engine.build");
});

test("routing: an unset environment keeps every run on the platform path", () => {
  const config = parseEngineConfig({});
  assert.equal(config.requested, false);
  assert.equal(config.ready, false);
  const dispatch = decideEngineDispatch(
    {
      projectId: "proj-one",
      projectType: "website",
      framework: "next-app-router",
      prompt: "build me a website",
    },
    config,
  );
  assert.equal(dispatch.route, "platform");
  if (dispatch.route === "platform") {
    assert.ok(dispatch.reasons.includes("flag_disabled"));
  }
});

test("routing: the production generation path does not import the engine", () => {
  const runAgent = readFileSync(
    new URL("../src/lib/mavly/run-agent.ts", import.meta.url),
    "utf8",
  );
  const worker = readFileSync(
    new URL("../src/lib/generation/worker.ts", import.meta.url),
    "utf8",
  );
  assert.equal(runAgent.includes("generation-engine"), false);
  assert.equal(worker.includes("generation-engine"), false);
});
