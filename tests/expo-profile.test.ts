import { test } from "node:test";
import assert from "node:assert/strict";

import { shouldGenerateExpoWeb } from "../src/lib/ai/expo-profile";

const manifest = (dependencies: Record<string, string>) => ({
  path: "package.json",
  content: JSON.stringify({ dependencies }),
});

test("android projects never select the Expo web profile", () => {
  assert.equal(
    shouldGenerateExpoWeb({
      projectType: "android",
      prompt: "build an expo app with react native",
    }),
    false,
  );
});

test("a bare website prompt stays on the default website profile", () => {
  assert.equal(
    shouldGenerateExpoWeb({
      projectType: "website",
      prompt: "build a landing page for a coffee shop",
    }),
    false,
  );
});

test("an explicit React Native request selects the Expo web profile", () => {
  assert.equal(
    shouldGenerateExpoWeb({
      projectType: "website",
      prompt: "Build a React Native app for tracking workouts",
    }),
    true,
  );
  assert.equal(
    shouldGenerateExpoWeb({
      projectType: "website",
      prompt: "make this an expo web app",
    }),
    true,
  );
});

test("a negated Expo/React Native request does not select the profile", () => {
  assert.equal(
    shouldGenerateExpoWeb({
      projectType: "website",
      prompt: "build a Next.js site, do not use React Native",
    }),
    false,
  );
  assert.equal(
    shouldGenerateExpoWeb({
      projectType: "website",
      prompt: "build a website without Expo",
    }),
    false,
  );
});

test("an existing Expo project keeps the profile even without the word in the prompt", () => {
  assert.equal(
    shouldGenerateExpoWeb({
      projectType: "website",
      prompt: "add a settings screen",
      existingFiles: [manifest({ expo: "~51.0.0" })],
    }),
    true,
  );
  assert.equal(
    shouldGenerateExpoWeb({
      projectType: "website",
      prompt: "add a settings screen",
      existingFiles: [{ path: "app.json", content: "{}" }],
    }),
    true,
  );
  assert.equal(
    shouldGenerateExpoWeb({
      projectType: "website",
      prompt: "add a settings screen",
      existingFiles: [manifest({ next: "16.0.0" })],
    }),
    false,
  );
});

test("a malformed existing manifest is not evidence of Expo", () => {
  assert.equal(
    shouldGenerateExpoWeb({
      projectType: "website",
      prompt: "add a settings screen",
      existingFiles: [{ path: "package.json", content: "{" }],
    }),
    false,
  );
});
