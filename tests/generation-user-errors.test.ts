import { test } from "node:test";
import assert from "node:assert/strict";

import {
  isProviderConfigurationFailure,
  userFacingGenerationError,
} from "../src/lib/generation/user-errors";
import type { GenerationErrorClass } from "../src/lib/generation/state-machine";

/**
 * ═══ TWO AUDIENCES, TWO STRINGS ══════════════════════════════════════════════
 *
 * The run row keeps the technical, redacted summary. The chat message is for the
 * person who typed the prompt. These tests pin the copy contract without
 * pretending any generation ran.
 */

test("a provider authentication failure does not echo the raw provider body", () => {
  const technical = "OpenRouter request failed (401): User not found.";
  const message = userFacingGenerationError(
    { errorClass: "provider_auth" },
    technical,
  );

  assert.notEqual(message, technical);
  assert.equal(message.includes("OpenRouter"), false);
  assert.equal(message.includes("User not found"), false);
  assert.match(message, /configuration problem/i);
  assert.match(message, /not a problem with your prompt or account/i);
  assert.match(message, /not billed/i);
});

test("a provider authentication failure never invites a pointless retry", () => {
  const message = userFacingGenerationError(
    { errorClass: "provider_auth" },
    "401",
  );
  assert.equal(/try again in a minute/i.test(message), false);
  assert.equal(/retry/i.test(message), false);
});

test("queue and timeout copy tells the user work is preserved", () => {
  const rateLimited = userFacingGenerationError(
    { errorClass: "provider_rate_limited" },
    "429",
  );
  assert.match(rateLimited, /accepted and nothing was lost/i);

  const timeout = userFacingGenerationError(
    { errorClass: "provider_timeout" },
    "timeout",
  );
  assert.match(timeout, /kept/i);
  assert.match(timeout, /checkpoint/i);
});

test("an unmapped class falls back to the technical message", () => {
  const technical = "Some bounded technical detail.";
  assert.equal(
    userFacingGenerationError(
      { errorClass: "unknown" as GenerationErrorClass },
      technical,
    ),
    technical,
  );
});

test("only provider authentication is classified as a configuration failure", () => {
  assert.equal(isProviderConfigurationFailure("provider_auth"), true);
  assert.equal(isProviderConfigurationFailure("provider_timeout"), false);
  assert.equal(isProviderConfigurationFailure(null), false);
});
