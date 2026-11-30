import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

/**
 * A durable plan is not execution. The regression guard is deliberately static:
 * it proves the two activity events are emitted at their real boundaries without
 * running a generation, a provider call, a database write or a server.
 */
test("plan_created and execution_started are emitted at distinct real boundaries", () => {
  const source = readFileSync("src/lib/mavly/run-agent.ts", "utf8");

  const manifestBoundary = source.indexOf("const onManifest = async (manifest: AgentManifest)");
  const planCreated = source.indexOf('type: "plan_created"', manifestBoundary);
  const prepareManagedBackend = source.indexOf("await prepareManagedBackend(manifest);", manifestBoundary);
  const prepareImageStage = source.indexOf("await prepareImageStage(manifest);", manifestBoundary);
  const executionStarted = source.indexOf('type: "execution_started"');
  const generateApp = source.indexOf("generated = await generateApp(nextGenerationInput, generationOptions);");

  assert.ok(manifestBoundary >= 0, "manifest callback exists");
  assert.ok(planCreated > manifestBoundary, "plan_created is emitted in the manifest callback");
  assert.ok(prepareManagedBackend > planCreated, "backend preparation follows the plan event");
  assert.ok(prepareImageStage > prepareManagedBackend, "image preparation follows backend preparation");
  assert.ok(
    executionStarted > prepareImageStage,
    "execution_started is emitted only after plan-time preparation",
  );
  assert.ok(generateApp > executionStarted, "execution_started precedes the engine call");
});

test("execution_started is emitted exactly once at the generateApp boundary", () => {
  const source = readFileSync("src/lib/mavly/run-agent.ts", "utf8");
  assert.equal(source.split('type: "execution_started"').length - 1, 1);
});
