import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";

import {
  isProjectInRuntimeCohort,
  parseRuntimeSandboxConfig,
  type RuntimeEnvironment,
  type RuntimeSandboxConfig,
} from "../src/lib/runtime-sandbox/config";
import {
  buildCommand,
  buildCommandFor,
  commandLine,
  detectRuntimeProject,
  dependencySourceProblems,
  devServerCommand,
  devServerCommandFor,
  installCommand,
  isReadyStatus,
  moduleEntryFromHtml,
  networkIsolationOf,
  previewHostFromUrl,
  previewHostMatchesPort,
  previewUrlFromProvider,
  readinessRedirectTarget,
  sanitizeTerminalOutput,
} from "../src/lib/runtime-sandbox/policy";
import {
  isStaleStart,
  runtimeLifetimeBudgetIsValid,
  runtimeStartBudgetMs,
  runtimeStartBudgetSeconds,
} from "../src/lib/runtime-sandbox/start-budget";
import {
  hashFileContent,
  planProjectSync,
  projectPathRejection,
  type SyncSourceFile,
} from "../src/lib/runtime-sandbox/paths";
import {
  canTransitionRuntimeState,
  runtimeProviderError,
  type RuntimeCheck,
  type RuntimeProviderErrorCode,
  type RuntimeSandboxProvider,
  type RuntimeSandboxRecord,
} from "../src/lib/runtime-sandbox/types";
import {
  getRuntimeSandboxStatus,
  runRuntimeBuildCheck,
  sourceHashForFiles,
  startRuntimeSandbox,
  stopRuntimeSandbox,
  syncRuntimeSandbox,
  type RuntimeFileLoader,
  type RuntimeServiceDeps,
} from "../src/lib/runtime-sandbox/service";
import {
  runtimeChecksFor,
  runtimeEvidenceFromRecord,
  runtimeEvidenceForPrompt,
  runtimeEvidenceMatchesSource,
  runtimeRepairSummary,
} from "../src/lib/runtime-sandbox/evidence";
import type {
  BeginRuntimeSandboxAnswer,
  BeginRuntimeSandboxInput,
  RuntimeSandboxStore,
  RuntimeStoreResult,
  UpdateRuntimeSandboxInput,
} from "../src/lib/runtime-sandbox/store";

/**
 * ═══ LIVE RUNTIME SANDBOX — PURE AND MOCKED ════════════════════════════════
 *
 * Nothing here creates a real E2B sandbox, touches Supabase or runs generated
 * code. The lifecycle is exercised through the same injected seam the routes
 * use: an in-memory store, a mocked provider, a fake readiness probe and a
 * fixed clock.
 *
 * ⚠️ THE REAL E2B ADAPTER IS NOT EXERCISED HERE. The tests prove Mavly's
 * decisions around it (fixed commands, path safety, readiness rules, cleanup);
 * they do not prove the vendor accepts them.
 */

const NOW = Date.parse("2026-10-29T12:00:00.000Z");

function env(overrides: RuntimeEnvironment = {}): RuntimeEnvironment {
  return {
    MAVLY_RUNTIME_SANDBOX_ENABLED: "on",
    MAVLY_RUNTIME_SANDBOX_PROJECTS: "demo-site",
    E2B_API_KEY: "e2b_test_key_value",
    MAVLY_RUNTIME_SANDBOX_TEMPLATE: "mavly-test-template",
    NEXT_PUBLIC_SUPABASE_URL: "https://example.supabase.co",
    ...overrides,
  };
}

function config(overrides: RuntimeEnvironment = {}): RuntimeSandboxConfig {
  return parseRuntimeSandboxConfig(env(overrides));
}

function projectFiles(overrides: Partial<Record<string, string>> = {}): SyncSourceFile[] {
  return [
    {
      path: "package.json",
      content: JSON.stringify({
        name: "demo",
        private: true,
        scripts: { dev: "vite", build: "vite build" },
        dependencies: { react: "^19.0.0", "react-dom": "^19.0.0" },
        devDependencies: { vite: "^7.0.0", "@vitejs/plugin-react": "^4.0.0" },
      }),
    },
    { path: "package-lock.json", content: "{}" },
    {
      path: "index.html",
      content:
        '<!doctype html><html><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>',
    },
    { path: "src/main.tsx", content: "export const ok = true;\n" },
    { path: "src/App.tsx", content: "export default function App() { return null; }\n" },
    { path: "node_modules/evil.js", content: "process.exit(1)" },
    { path: ".env", content: "SECRET=value" },
    { path: "README.md", content: "# Demo\n" },
  ].map((file) => ({
    path: file.path,
    content: overrides[file.path] ?? file.content,
  }));
}

function baseRecord(overrides: Partial<RuntimeSandboxRecord> = {}): RuntimeSandboxRecord {
  return {
    id: randomUUID(),
    projectId: "demo-site",
    runId: null,
    provider: "e2b",
    sandboxId: "sandbox_abc123",
    framework: "react_vite",
    state: "ready",
    sourceHash: "a".repeat(64),
    syncedPaths: ["package.json", "index.html"],
    port: 5173,
    previewUrl: "https://5173-sandbox.e2b.app",
    failureCode: null,
    failureReason: null,
    logs: "ready",
    diagnostics: { devPid: 42, healthHttpStatus: 200 },
    installMs: 1_000,
    startupMs: 500,
    commandCount: 2,
    maxLifetimeSeconds: 1800,
    createdAt: new Date(NOW).toISOString(),
    updatedAt: new Date(NOW).toISOString(),
    lastActivityAt: new Date(NOW).toISOString(),
    expiresAt: new Date(NOW + 30 * 60_000).toISOString(),
    stoppedAt: null,
    ...overrides,
  };
}

class MemoryStore implements RuntimeSandboxStore {
  version: number | null = 64;
  rows: RuntimeSandboxRecord[] = [];
  beginOverride: RuntimeStoreResult<BeginRuntimeSandboxAnswer> | null = null;
  updateCalls: UpdateRuntimeSandboxInput[] = [];
  cleanupEnqueued: string[] = [];

  async schemaVersion(): Promise<number | null> {
    return this.version;
  }

  async latest(projectId: string): Promise<RuntimeStoreResult<RuntimeSandboxRecord | null>> {
    const rows = this.rows
      .filter((row) => row.projectId === projectId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return { ok: true, data: rows.length ? rows[rows.length - 1] : null };
  }

  async begin(
    input: BeginRuntimeSandboxInput,
  ): Promise<RuntimeStoreResult<BeginRuntimeSandboxAnswer>> {
    if (this.beginOverride) return this.beginOverride;
    const active = this.rows.find(
      (row) =>
        row.projectId === input.projectId &&
        ["provisioning", "syncing", "installing", "starting", "ready", "stopping"].includes(
          row.state,
        ),
    );
    if (active) return { ok: true, data: { created: false, record: active } };
    const record = baseRecord({
      id: randomUUID(),
      projectId: input.projectId,
      sandboxId: null,
      state: "provisioning",
      sourceHash: input.sourceHash,
      syncedPaths: [],
      port: null,
      previewUrl: null,
      logs: "",
      diagnostics: {},
      installMs: null,
      startupMs: null,
      commandCount: 0,
      maxLifetimeSeconds: input.maxLifetimeSeconds,
      expiresAt: new Date(NOW + input.maxLifetimeSeconds * 1000).toISOString(),
    });
    this.rows.push(record);
    return { ok: true, data: { created: true, record } };
  }

  async update(
    input: UpdateRuntimeSandboxInput,
  ): Promise<RuntimeStoreResult<RuntimeSandboxRecord>> {
    this.updateCalls.push(input);
    const index = this.rows.findIndex((row) => row.id === input.id);
    if (index === -1) return { ok: false, error: "not found", code: "NOT_FOUND" };
    const current = this.rows[index];
    const next: RuntimeSandboxRecord = {
      ...current,
      state: input.state ?? current.state,
      sandboxId: input.sandboxId ?? current.sandboxId,
      port: input.port ?? current.port,
      previewUrl: input.previewUrl ?? current.previewUrl,
      failureCode: input.failureCode ?? current.failureCode,
      failureReason: input.failureReason ?? current.failureReason,
      logs: input.logs ?? current.logs,
      diagnostics: input.diagnostics ?? current.diagnostics,
      syncedPaths: input.syncedPaths ?? current.syncedPaths,
      installMs: input.installMs ?? current.installMs,
      startupMs: input.startupMs ?? current.startupMs,
      updatedAt: new Date(NOW).toISOString(),
      lastActivityAt: new Date(NOW).toISOString(),
      stoppedAt:
        input.state && ["stopped", "expired", "failed"].includes(input.state)
          ? new Date(NOW).toISOString()
          : current.stoppedAt,
    };
    this.rows[index] = next;
    return { ok: true, data: next };
  }

  async stop(
    projectId: string,
    id: string,
  ): Promise<RuntimeStoreResult<RuntimeSandboxRecord | null>> {
    const row = this.rows.find((entry) => entry.id === id && entry.projectId === projectId);
    if (!row) return { ok: true, data: null };
    if (["stopped", "expired", "failed"].includes(row.state)) return { ok: true, data: row };
    row.state = "stopping";
    return { ok: true, data: row };
  }

  async enqueueCleanup(runtimeSandboxId: string) {
    this.cleanupEnqueued.push(runtimeSandboxId);
    return { ok: true as const, data: { id: runtimeSandboxId, sandboxId: "sandbox_abc123" } };
  }

  async sync(input: {
    id: string;
    sourceHash: string;
    syncedPaths: string[];
    logs: string;
    diagnostics: Record<string, unknown>;
    extendSeconds: number | null;
  }): Promise<RuntimeStoreResult<RuntimeSandboxRecord>> {
    const index = this.rows.findIndex((row) => row.id === input.id);
    if (index === -1) return { ok: false, error: "not found", code: "NOT_FOUND" };
    if (this.rows[index].state !== "ready") {
      return { ok: false, error: "The runtime sandbox rejected an invalid lifecycle update.", code: "RUNTIME_SANDBOX_INVALID" };
    }
    const next: RuntimeSandboxRecord = {
      ...this.rows[index],
      sourceHash: input.sourceHash,
      syncedPaths: input.syncedPaths,
      logs: input.logs,
      diagnostics: input.diagnostics,
      updatedAt: new Date(NOW).toISOString(),
      lastActivityAt: new Date(NOW).toISOString(),
    };
    this.rows[index] = next;
    return { ok: true, data: next };
  }
}

interface MockProvider {
  provider: RuntimeSandboxProvider;
  calls: {
    create: number;
    /** The `timeoutMs` of every `create` call, in order. */
    createLifetimeMs: number[];
    write: number;
    run: string[];
    startBackground: number;
    isRunning: number;
    destroy: number;
    denyEgress: number;
  };
  setAlive(alive: boolean): void;
  setProcessExit(afterCalls: number): void;
  setInstallExit(code: number): void;
  /** Make `isRunning` fail with a non-`not_found` provider error. */
  setRunningError(code: RuntimeProviderErrorCode | null): void;
  /** Make `removeFiles` report these paths as failed. */
  setRemoveFailures(paths: string[]): void;
  /** The exact paths `removeFiles` was asked to remove. */
  removedPaths: string[];
}

function mockProvider(
  options: {
    host?: string;
    installExit?: number;
    alive?: boolean;
  } = {},
): MockProvider {
  let alive = options.alive ?? true;
  let exitAfter = Number.POSITIVE_INFINITY;
  let processCalls = 0;
  let installExit = options.installExit ?? 0;
  let runningError: RuntimeProviderErrorCode | null = null;
  let removeFailures: string[] = [];
  const removedPaths: string[] = [];
  const calls = {
    create: 0,
    createLifetimeMs: [] as number[],
    write: 0,
    run: [] as string[],
    startBackground: 0,
    isRunning: 0,
    destroy: 0,
    denyEgress: 0,
  };

  const provider: RuntimeSandboxProvider = {
    name: "e2b",
    async create(input) {
      calls.create += 1;
      calls.createLifetimeMs.push(input.timeoutMs);
      return { ok: true, value: { sandboxId: "sandbox_abc123" } };
    },
    async connect() {
      return { ok: true, value: { sandboxId: "sandbox_abc123" } };
    },
    async isRunning() {
      calls.isRunning += 1;
      if (runningError) {
        return {
          ok: false,
          error: runtimeProviderError(runningError, "provider unavailable"),
        };
      }
      return { ok: true, value: alive };
    },
    async writeFiles(_sandboxId, _directory, files) {
      calls.write += files.length;
      return { ok: true, value: { written: files.length } };
    },
    async removeFiles(_sandboxId, _directory, paths) {
      removedPaths.push(...paths);
      const failed = paths.filter((path) => removeFailures.includes(path));
      return {
        ok: true,
        value: failed.length > 0 ? { removed: paths.length - failed.length, failed } : { removed: paths.length },
      };
    },
    async run(_sandboxId, command) {
      calls.run.push(commandLine(command));
      const exitCode = command.command.endsWith("vite") && command.args[0] === "build" ? 0 : installExit;
      return {
        ok: true,
        value: { exitCode, stdout: "installed", stderr: "", durationMs: 500 },
      };
    },
    async startBackground() {
      calls.startBackground += 1;
      return { ok: true, value: { pid: 4242 } };
    },
    async killProcess() {
      return { ok: true, value: true };
    },
    async listProcesses() {
      processCalls += 1;
      if (!alive || processCalls > exitAfter) return { ok: true, value: [] };
      return { ok: true, value: [{ pid: 4242, command: "vite" }] };
    },
    async readText() {
      return { ok: true, value: "VITE v7 ready in 412 ms" };
    },
    async previewHost() {
      return { ok: true, value: options.host ?? "5173-sandbox.e2b.app" };
    },
    async denyEgress() {
      calls.denyEgress += 1;
      return { ok: true, value: undefined };
    },
    async setLifetime() {
      return { ok: true, value: undefined };
    },
    async destroy() {
      calls.destroy += 1;
      return { ok: true, value: "deleted" };
    },
  };

  return {
    provider,
    calls,
    removedPaths,
    setAlive(value: boolean) {
      alive = value;
    },
    setProcessExit(afterCalls: number) {
      exitAfter = afterCalls;
    },
    setInstallExit(code: number) {
      installExit = code;
    },
    setRunningError(code: RuntimeProviderErrorCode | null) {
      runningError = code;
    },
    setRemoveFailures(paths: string[]) {
      removeFailures = paths;
    },
  };
}

function deps(
  store: MemoryStore,
  provider: MockProvider,
  input: {
    probe?: () => Promise<{ status: number } | null>;
    files?: SyncSourceFile[];
    startupTimeoutMs?: number;
  } = {},
): RuntimeServiceDeps {
  const loader: RuntimeFileLoader = async () => ({
    ok: true,
    data: input.files ?? projectFiles(),
  });
  /**
   * A monotonic fake clock. A frozen one would make the readiness poll's
   * deadline unreachable, which is exactly the kind of test-only deadlock that
   * hides a timeout bug.
   */
  let clock = NOW;
  return {
    config: {
      ...config(),
      startupTimeoutMs: input.startupTimeoutMs ?? 40,
      installTimeoutMs: 5_000,
      idleSeconds: 600,
    },
    store,
    provider: provider.provider,
    loader,
    probe: input.probe ?? (async () => ({ status: 200 })),
    now: () => ++clock,
    pollIntervalMs: 1,
  };
}

// ── Configuration ───────────────────────────────────────────────────────────

test("runtime previews are off and not ready by default", () => {
  const parsed = parseRuntimeSandboxConfig({});
  assert.equal(parsed.requested, false);
  assert.equal(parsed.ready, false);
  assert.equal(parsed.apiKey, null);
  assert.equal(parsed.problems.includes("disabled"), true);
});

test("a complete runtime configuration is ready", () => {
  const parsed = config({ MAVLY_RUNTIME_SANDBOX_PORT: "3000" });
  assert.equal(parsed.ready, true, parsed.problems.join(","));
  assert.equal(parsed.cohort[0], "demo-site");
  assert.equal(parsed.allowAllProjects, false);
  assert.equal(parsed.port, 3000);
  assert.equal(parsed.maxLifetimeSeconds, 1800);
  assert.equal(parsed.apiKey, "e2b_test_key_value");
});

test("an absent or empty project list enables every eligible project", () => {
  for (const value of [undefined, "", "   ", "*"]) {
    const parsed = config(
      value === undefined
        ? { MAVLY_RUNTIME_SANDBOX_PROJECTS: undefined }
        : { MAVLY_RUNTIME_SANDBOX_PROJECTS: value },
    );
    assert.equal(parsed.ready, true, `${String(value)}: ${parsed.problems.join(",")}`);
    assert.equal(parsed.allowAllProjects, true);
    assert.deepEqual(parsed.cohort, []);
    assert.equal(isProjectInRuntimeCohort("any-project", parsed), true);
    assert.equal(isProjectInRuntimeCohort("another-project", parsed), true);
  }
});

test("an explicit project list is an optional restriction, not a prerequisite", () => {
  const parsed = config({ MAVLY_RUNTIME_SANDBOX_PROJECTS: "demo-site;other-site" });
  assert.equal(parsed.ready, true, parsed.problems.join(","));
  assert.equal(parsed.allowAllProjects, false);
  assert.deepEqual(parsed.cohort, ["demo-site", "other-site"]);
  assert.equal(isProjectInRuntimeCohort("demo-site", parsed), true);
  assert.equal(isProjectInRuntimeCohort("a-third-site", parsed), false);
});

test("a malformed explicit project list is refused instead of guessed", () => {
  const parsed = config({ MAVLY_RUNTIME_SANDBOX_PROJECTS: "," });
  assert.equal(parsed.ready, false);
  assert.equal(parsed.problems.includes("invalid_cohort"), true);
});

test("out-of-range limits are refused, not silently clamped to a different number", () => {
  const parsed = config({
    MAVLY_RUNTIME_SANDBOX_MAX_LIFETIME_SECONDS: "7200",
    MAVLY_RUNTIME_SANDBOX_MAX_TOTAL_BYTES: "999999999",
  });
  assert.equal(parsed.ready, false);
  assert.equal(parsed.problems.includes("invalid_limit"), true);
  /** The fallback, not the rejected value: 7200 s exceeds the provider ceiling. */
  assert.equal(parsed.maxLifetimeSeconds, 1800);
  assert.equal(parsed.maxTotalBytes, 4 * 1024 * 1024);
});

test("a missing key, an invalid template and an invalid port are reported", () => {
  const parsed = config({
    E2B_API_KEY: "",
    MAVLY_RUNTIME_SANDBOX_TEMPLATE: "bad template!",
    MAVLY_RUNTIME_SANDBOX_PORT: "80",
  });
  assert.equal(parsed.ready, false);
  assert.equal(parsed.problems.includes("missing_api_key"), true);
  assert.equal(parsed.problems.includes("invalid_template"), true);
  assert.equal(parsed.problems.includes("invalid_port"), true);
  assert.equal(parsed.apiKey, null);
});

test("the runtime requires an explicit template instead of defaulting to base", () => {
  const parsed = config({ MAVLY_RUNTIME_SANDBOX_TEMPLATE: "" });
  assert.equal(parsed.ready, false);
  assert.equal(parsed.problems.includes("missing_template"), true);
  assert.equal(parsed.template, "");
});

test("QA flags are separately opt-in and the cohort never splits on spaces", () => {
  const parsed = config({
    MAVLY_RUNTIME_SANDBOX_PROJECTS: "demo-site, Alpha App",
    MAVLY_RUNTIME_SANDBOX_QA_EVIDENCE: "on",
  });
  assert.equal(parsed.ready, false);
  assert.equal(parsed.problems.includes("invalid_cohort"), true);
  assert.equal(parsed.qaEvidence, true);
  assert.equal(parsed.qaBuild, false);
});

// ── Framework detection and commands ────────────────────────────────────────

test("a persisted React + Vite project is supported and its entry is resolved", () => {
  const support = detectRuntimeProject(projectFiles());
  assert.equal(support.supported, true);
  assert.equal(support.framework, "react_vite");
  assert.equal(support.hasLockfile, true);
  assert.equal(support.entryHtml, "index.html");
  assert.equal(moduleEntryFromHtml('<script type="module" src="/src/main.tsx"></script>'), "src/main.tsx");
});

test("a project without the declared Vite dependency is refused, not guessed", () => {
  const support = detectRuntimeProject(
    projectFiles({
      "package.json": JSON.stringify({ dependencies: { react: "19" } }),
    }),
  );
  assert.equal(support.supported, false);
  assert.equal(support.reason, "missing_vite_dependency");
  assert.match(support.detail ?? "", /React project/);
});

test("a Next.js project is supported and its router entry is resolved", () => {
  const supportedFiles = [
    {
      path: "package.json",
      content: JSON.stringify({
        dependencies: { next: "16", react: "19" },
      }),
    },
    { path: "app/layout.tsx", content: "export default function Layout({ children }) { return children; }\n" },
    { path: "app/page.tsx", content: "export default function Page() { return null; }\n" },
  ];
  const support = detectRuntimeProject(supportedFiles);
  assert.equal(support.supported, true);
  assert.equal(support.framework, "nextjs");
  assert.equal(support.entryHtml, "app/layout.tsx");

  // A Next.js manifest without a router entry has nothing to render: it is
  // refused before a dev server is ever started.
  const noEntry = detectRuntimeProject([
    {
      path: "package.json",
      content: JSON.stringify({ dependencies: { next: "16", react: "19" } }),
    },
  ]);
  assert.equal(noEntry.supported, false);
  assert.equal(noEntry.reason, "missing_entry_module");
  assert.match(noEntry.detail ?? "", /app\/layout or app\/page/);

  // Even a config-only project (no manifest dependency) is classified as
  // Next.js rather than as a missing Vite dependency.
  const configOnly = detectRuntimeProject([
    ...projectFiles({
      "package.json": JSON.stringify({ dependencies: { react: "19" } }),
    }),
    { path: "next.config.ts", content: "export default {};\n" },
  ]);
  assert.equal(configOnly.supported, false);
  assert.equal(configOnly.reason, "missing_entry_module");
});

test("an Expo + React Native Web project is supported when config and entry exist", () => {
  const expoFiles = (overrides: Record<string, string> = {}, extra: SyncSourceFile[] = []) => [
    {
      path: "package.json",
      content: JSON.stringify({
        dependencies: {
          expo: "~54.0.0",
          react: "19.0.0",
          "react-native": "0.81.0",
          "react-native-web": "~0.21.0",
        },
      }),
    },
    ...extra,
  ].map((file) => ({ ...file, content: overrides[file.path] ?? file.content }));

  const router = detectRuntimeProject(
    expoFiles({}, [
      { path: "app.json", content: JSON.stringify({ expo: { name: "demo" } }) },
      { path: "app/_layout.tsx", content: "export default function RootLayout() { return null; }\n" },
    ]),
  );
  assert.equal(router.supported, true);
  assert.equal(router.framework, "expo_web");
  assert.equal(router.entryHtml, "app/_layout.tsx");

  const classic = detectRuntimeProject(
    expoFiles({}, [
      { path: "app.config.ts", content: "export default {};\n" },
      { path: "App.tsx", content: "export default function App() { return null; }\n" },
    ]),
  );
  assert.equal(classic.supported, true);
  assert.equal(classic.framework, "expo_web");
  assert.equal(classic.entryHtml, "App.tsx");

  const nativeOnly = detectRuntimeProject(
    expoFiles(
      {
        "package.json": JSON.stringify({
          dependencies: { expo: "~54.0.0", react: "19.0.0", "react-native": "0.81.0" },
        }),
      },
      [
        { path: "app.json", content: JSON.stringify({ expo: { name: "demo" } }) },
        { path: "App.tsx", content: "export default function App() { return null; }\n" },
      ],
    ),
  );
  assert.equal(nativeOnly.supported, false);
  assert.equal(nativeOnly.reason, "expo_web_unsupported");
  assert.match(nativeOnly.detail ?? "", /react-native-web/);

  const noConfig = detectRuntimeProject(
    expoFiles({}, [
      { path: "App.tsx", content: "export default function App() { return null; }\n" },
    ]),
  );
  assert.equal(noConfig.supported, false);
  assert.equal(noConfig.reason, "missing_expo_entry");

  const noEntry = detectRuntimeProject(
    expoFiles({}, [{ path: "app.json", content: JSON.stringify({ expo: { name: "demo" } }) }]),
  );
  assert.equal(noEntry.supported, false);
  assert.equal(noEntry.reason, "missing_expo_entry");
});

test("each supported framework has a fixed dev and build command", () => {
  const vite = devServerCommandFor("react_vite", { port: 5173 });
  assert.equal(vite.command, "./node_modules/.bin/vite");
  assert.deepEqual(vite.args, ["--host", "0.0.0.0", "--port", "5173", "--strictPort"]);

  const next = devServerCommandFor("nextjs", { port: 3000 });
  assert.equal(next.command, "./node_modules/.bin/next");
  assert.deepEqual(next.args, ["dev", "--hostname", "0.0.0.0", "--port", "3000"]);

  const expo = devServerCommandFor("expo_web", { port: 8081 });
  assert.equal(expo.command, "env");
  assert.deepEqual(expo.args, [
    "CI=1",
    "./node_modules/.bin/expo",
    "start",
    "--web",
    "--host",
    "lan",
    "--port",
    "8081",
  ]);

  assert.deepEqual(buildCommandFor("react_vite").args, ["build"]);
  assert.deepEqual(buildCommandFor("nextjs").args, ["build"]);
  assert.deepEqual(buildCommandFor("expo_web").args, ["export", "--platform", "web", "--output-dir", "dist"]);

  for (const framework of ["react_vite", "nextjs", "expo_web"] as const) {
    assert.throws(() => devServerCommandFor(framework, { port: 80 }));
  }
});

test("another non-Vite framework is named instead of reported as a Vite gap", () => {
  const support = detectRuntimeProject(
    projectFiles({
      "package.json": JSON.stringify({
        dependencies: { react: "19" },
        devDependencies: { "@sveltejs/kit": "2", vite: "7" },
      }),
    }),
  );
  assert.equal(support.reason, "unsupported_framework");
  assert.match(support.detail ?? "", /SvelteKit/);
});

test("a package without React is refused before the Vite check", () => {
  const support = detectRuntimeProject(
    projectFiles({
      "package.json": JSON.stringify({ devDependencies: { vite: "7" } }),
    }),
  );
  assert.equal(support.reason, "missing_react_dependency");
});

test("yarn/pnpm/bun projects are refused rather than converted", () => {
  const files = [...projectFiles(), { path: "yarn.lock", content: "" }];
  const support = detectRuntimeProject(files);
  assert.equal(support.supported, false);
  assert.equal(support.reason, "unsupported_package_manager");
});

/**
 * ═══ AN ABSENT ROOT package.json IS FOUR DIFFERENT FACTS ════════════════════
 *
 * The workspace used to be told "This project has no package.json at its root"
 * for every one of these, including a project that simply had not been generated
 * yet and a static site that must never have a manifest. Each case below pins the
 * reason AND the absence of the old defect phrasing in the states where nothing
 * is actually wrong.
 */

test("a project with no saved files is reported as empty, not as a missing manifest", () => {
  const support = detectRuntimeProject([]);
  assert.equal(support.supported, false);
  assert.equal(support.reason, "no_project_files");
  assert.match(support.detail ?? "", /no saved files yet/i);
  assert.doesNotMatch(support.detail ?? "", /no package\.json/i);
});

test("a static HTML project is not a Node project that lost its manifest", () => {
  const support = detectRuntimeProject([
    { path: "index.html", content: "<!doctype html><html><body>Hello</body></html>" },
    { path: "styles.css", content: "body{margin:0}" },
  ]);
  assert.equal(support.supported, false);
  assert.equal(support.reason, "static_site");
  assert.match(support.detail ?? "", /static HTML project/i);
  assert.doesNotMatch(support.detail ?? "", /at its root/i);
});

test("a manifest that exists only in a subdirectory is named, not denied", () => {
  const support = detectRuntimeProject([
    {
      path: "web/package.json",
      content: JSON.stringify({ dependencies: { react: "19", vite: "7" } }),
    },
    { path: "web/index.html", content: '<script type="module" src="./src/main.tsx"></script>' },
    { path: "web/src/main.tsx", content: "console.log('x');\n" },
  ]);
  assert.equal(support.supported, false);
  assert.equal(support.reason, "nested_package_json");
  assert.match(support.detail ?? "", /web\/package\.json/);
});

test("a Node-shaped project without a root manifest keeps an accurate report", () => {
  const support = detectRuntimeProject([
    { path: "app/page.tsx", content: "export default function Page() { return null; }\n" },
  ]);
  assert.equal(support.supported, false);
  assert.equal(support.reason, "missing_package_json");
  assert.match(support.detail ?? "", /project root/i);
  // The remedy is stated, and the promise is that Mavly does not create one.
  assert.match(support.detail ?? "", /never generates or overwrites/i);
});

test("an index.html that references a missing module is refused", () => {
  const support = detectRuntimeProject(
    projectFiles({
      "index.html": '<script type="module" src="/src/missing.tsx"></script>',
    }),
  );
  assert.equal(support.supported, false);
  assert.equal(support.reason, "missing_entry_module");
});

test("installation never runs lifecycle scripts and the dev server is fixed", () => {
  const install = installCommand({ hasLockfile: true });
  assert.equal(install.command, "npm");
  assert.deepEqual(install.args.slice(0, 2), ["ci", "--ignore-scripts"]);
  assert.equal(install.cwd, "/home/user/project");

  const installNoLock = installCommand({ hasLockfile: false });
  assert.deepEqual(installNoLock.args.slice(0, 2), ["install", "--ignore-scripts"]);

  const dev = devServerCommand({ port: 5173 });
  assert.equal(dev.command, "./node_modules/.bin/vite");
  assert.deepEqual(dev.args, ["--host", "0.0.0.0", "--port", "5173", "--strictPort"]);
  assert.equal(buildCommand().args[0], "build");
  assert.throws(() => devServerCommand({ port: 80 }));
});

test("shell arguments are quoted as defence in depth", () => {
  assert.equal(
    commandLine({ command: "npm", args: ["ci", "--ignore-scripts"], cwd: "/x" }),
    "npm ci --ignore-scripts",
  );
  assert.equal(
    commandLine({ command: "echo", args: ["a; rm -rf /"], cwd: "/x" }),
    "echo 'a; rm -rf /'",
  );
});

// ── File policy ─────────────────────────────────────────────────────────────

test("path traversal, absolute paths, backslashes and secret paths are refused", () => {
  assert.equal(projectPathRejection("../etc/passwd"), "traversal");
  assert.equal(projectPathRejection("/etc/passwd"), "absolute");
  assert.equal(projectPathRejection("src\\main.tsx"), "backslash");
  assert.equal(projectPathRejection(".env.local"), "excluded");
  assert.equal(projectPathRejection("node_modules/x.js"), "excluded");
  assert.equal(projectPathRejection("src/main.tsx"), null);
});

test("a sync excludes secrets and runtime output, keeps nesting and reports removals", () => {
  const previous = ["src/old.tsx", "README.md", "node_modules/x.js"];
  const plan = planProjectSync(
    projectFiles(),
    { maxFiles: 20, maxFileBytes: 1024 * 1024, maxTotalBytes: 4 * 1024 * 1024 },
    previous,
  );
  const paths = plan.files.map((file) => file.path);
  assert.equal(paths.includes("node_modules/evil.js"), false);
  assert.equal(paths.includes(".env"), false);
  assert.equal(paths.includes("src/App.tsx"), true);
  assert.deepEqual(plan.removed, ["src/old.tsx"]);
  assert.equal(plan.skipped.some((file) => file.path === ".env" && file.reason === "excluded"), true);
});

test("file-count and byte limits are enforced and reported", () => {
  const plan = planProjectSync(projectFiles(), {
    maxFiles: 2,
    maxFileBytes: 20,
    maxTotalBytes: 30,
  });
  assert.equal(plan.files.length <= 2, true);
  assert.equal(plan.bytes <= 30, true);
  assert.equal(plan.skipped.some((file) => file.reason === "too_large"), true);
});

test("a sync writes only files whose content hash changed", () => {
  const files = projectFiles();
  const limits = { maxFiles: 20, maxFileBytes: 1024 * 1024, maxTotalBytes: 4 * 1024 * 1024 };
  const first = planProjectSync(files, limits);
  const second = planProjectSync(files, limits, first.authoritativePaths, first.fileHashes);
  assert.equal(first.files.length, first.authoritativePaths.length);
  assert.equal(second.files.length, 0, "unchanged files are not rewritten");
  assert.deepEqual(second.authoritativePaths, first.authoritativePaths);
  assert.deepEqual(second.removed, []);
  assert.equal(hashFileContent("same"), hashFileContent("same"));

  const changed = files.map((file) =>
    file.path === "src/App.tsx" ? { ...file, content: `${file.content}\n// changed\n` } : file,
  );
  const third = planProjectSync(changed, limits, second.authoritativePaths, second.fileHashes);
  assert.deepEqual(third.files.map((file) => file.path), ["src/App.tsx"]);
});

// ── Preview host and logs ───────────────────────────────────────────────────

test("only a provider E2B host can become an embedded preview URL", () => {
  assert.equal(previewUrlFromProvider("5173-abc.e2b.app"), "https://5173-abc.e2b.app");
  assert.equal(previewUrlFromProvider("5173-abc.e2b.app/path"), null);
  assert.equal(previewUrlFromProvider("evil.example.com"), null);
  assert.equal(previewUrlFromProvider("5173-abc.e2b.app?x=1"), null);
  assert.equal(previewHostFromUrl("https://5173-abc.e2b.app/"), "5173-abc.e2b.app");
  assert.equal(previewHostFromUrl("http://5173-abc.e2b.app"), null);
  assert.equal(isReadyStatus(200), true);
  assert.equal(isReadyStatus(204), true);
  assert.equal(isReadyStatus(302), true);
  assert.equal(isReadyStatus(500), false);
});

test("terminal output is bounded and redacted before it can be stored", () => {
  const raw = [
    "\u001b[32mready\u001b[0m",
    "token e2b_abcdefghijklmnopqrstuvwxyz",
    "Authorization: Bearer abcdefghijklmnop",
    "https://secret.example.com/path",
    "x".repeat(20_000),
  ].join("\n");
  const clean = sanitizeTerminalOutput(raw, 1_000);
  assert.equal(clean.includes("e2b_abcdefghijklmnopqrstuvwxyz"), false);
  assert.equal(clean.includes("Bearer abcdefghijklmnop"), false);
  assert.equal(clean.includes("https://secret.example.com/path"), false);
  assert.equal(clean.includes("\u001b"), false);
  assert.equal(clean.length <= 1_000, true);
});

// ── Lifecycle ───────────────────────────────────────────────────────────────

function clientStub() {
  return {} as never;
}

test("sandbox creation spends the lifetime budget on the provider, not the create-call deadline", async () => {
  /**
   * E2B `Sandbox.create({ timeoutMs })` is the SANDBOX LIFETIME, not an API-call
   * deadline. Passing the create budget here would expire the sandbox in the
   * middle of `npm install`. The lifetime budget belongs in `timeoutMs`; the
   * create call itself is bounded separately by the adapter.
   */
  const store = new MemoryStore();
  const provider = mockProvider();
  const options = deps(store, provider);
  options.config = {
    ...config(),
    createTimeoutMs: 47_000,
    maxLifetimeSeconds: 1_800,
    installTimeoutMs: 5_000,
    startupTimeoutMs: 40,
    idleSeconds: 600,
  };

  const started = await startRuntimeSandbox({
    client: clientStub(),
    projectId: "demo-site",
    projectType: "website",
    deps: options,
  });

  assert.equal(started.ok, true, started.message ?? "");
  assert.deepEqual(provider.calls.createLifetimeMs, [1_800_000]);
});

test("a supported project starts, installs, verifies readiness and is reused", async () => {
  const store = new MemoryStore();
  const provider = mockProvider();
  const options = deps(store, provider);

  const started = await startRuntimeSandbox({
    client: clientStub(),
    projectId: "demo-site",
    projectType: "website",
    deps: options,
  });
  assert.equal(started.ok, true, started.message ?? "");
  assert.equal(started.outcome, "started");
  assert.equal(started.status?.session?.state, "ready");
  assert.equal(started.status?.session?.previewUrl, "https://5173-sandbox.e2b.app");
  assert.equal(provider.calls.create, 1);
  assert.equal(provider.calls.run.some((line) => line.includes("--ignore-scripts")), true);
  assert.equal(provider.calls.startBackground, 1);
  assert.equal(provider.calls.denyEgress, 1);
  assert.equal(store.rows[0].state, "ready");
  /** node_modules and .env never cross the boundary; six files remain. */
  assert.equal(provider.calls.write, 6);

  const reused = await startRuntimeSandbox({
    client: clientStub(),
    projectId: "demo-site",
    projectType: "website",
    deps: options,
  });
  assert.equal(reused.ok, true);
  assert.equal(reused.outcome, "reused");
  assert.equal(provider.calls.create, 1, "reuse must not create a second sandbox");
  assert.equal(provider.calls.startBackground, 1, "reuse must not start a second server");
});

test("an unsupported project never creates a sandbox", async () => {
  const store = new MemoryStore();
  const provider = mockProvider();
  const started = await startRuntimeSandbox({
    client: clientStub(),
    projectId: "demo-site",
    projectType: "website",
    deps: deps(store, provider, {
      files: [{ path: "index.html", content: "<html></html>" }],
    }),
  });
  assert.equal(started.ok, false);
  assert.equal(started.code, "RUNTIME_SANDBOX_UNSUPPORTED");
  assert.equal(provider.calls.create, 0);
  assert.equal(store.rows.length, 0);
});

test("a disabled deployment reports unavailable and does nothing", async () => {
  const store = new MemoryStore();
  const provider = mockProvider();
  const options = deps(store, provider);
  options.config = parseRuntimeSandboxConfig({});
  const started = await startRuntimeSandbox({
    client: clientStub(),
    projectId: "demo-site",
    projectType: "website",
    deps: options,
  });
  assert.equal(started.ok, false);
  assert.equal(started.code, "RUNTIME_SANDBOX_NOT_CONFIGURED");
  assert.equal(provider.calls.create, 0);
});

test("an explicit restriction still refuses an unlisted project", async () => {
  const store = new MemoryStore();
  const provider = mockProvider();
  const options = deps(store, provider);
  options.config = config({ MAVLY_RUNTIME_SANDBOX_PROJECTS: "another-project" });
  const started = await startRuntimeSandbox({
    client: clientStub(),
    projectId: "demo-site",
    projectType: "website",
    deps: options,
  });
  assert.equal(started.ok, false);
  assert.equal(started.code, "RUNTIME_SANDBOX_NOT_CONFIGURED");
  assert.equal(started.status?.capability.reason, "project_not_enabled");
  assert.equal(provider.calls.create, 0);
});

test("global enablement starts a project that was never allowlisted", async () => {
  const store = new MemoryStore();
  const provider = mockProvider();
  const options = deps(store, provider);
  options.config = {
    ...config({ MAVLY_RUNTIME_SANDBOX_PROJECTS: "" }),
    installTimeoutMs: 5_000,
    startupTimeoutMs: 40,
    idleSeconds: 600,
  };
  const started = await startRuntimeSandbox({
    client: clientStub(),
    projectId: "brand-new-project",
    projectType: "website",
    deps: options,
  });
  assert.equal(started.ok, true, started.message ?? "");
  assert.equal(provider.calls.create, 1);
  assert.equal(started.status?.capability.reason, null);
  assert.equal(started.status?.session?.state, "ready");
});

test("an install failure is recorded, the sandbox destroyed and never ready", async () => {
  const store = new MemoryStore();
  const provider = mockProvider({ installExit: 1 });
  const started = await startRuntimeSandbox({
    client: clientStub(),
    projectId: "demo-site",
    projectType: "website",
    deps: deps(store, provider),
  });
  assert.equal(started.ok, false);
  assert.equal(started.code, "RUNTIME_SANDBOX_FAILED");
  assert.equal(started.status?.session?.state, "failed");
  assert.equal(started.status?.session?.failureCode, "INSTALL_FAILED");
  assert.equal(provider.calls.destroy, 1);
  assert.equal(provider.calls.startBackground, 0);
});

test("a dev server that exits immediately fails with an honest reason", async () => {
  const store = new MemoryStore();
  const provider = mockProvider();
  provider.setProcessExit(0);
  const started = await startRuntimeSandbox({
    client: clientStub(),
    projectId: "demo-site",
    projectType: "website",
    deps: deps(store, provider),
  });
  assert.equal(started.ok, false);
  assert.equal(started.status?.session?.state, "failed");
  assert.equal(started.status?.session?.failureCode, "DEV_SERVER_EXITED");
  assert.equal(provider.calls.destroy, 1);
});

test("a server that never answers is a startup timeout, not ready", async () => {
  const store = new MemoryStore();
  const provider = mockProvider();
  const started = await startRuntimeSandbox({
    client: clientStub(),
    projectId: "demo-site",
    projectType: "website",
    deps: deps(store, provider, {
      probe: async () => null,
      startupTimeoutMs: 5,
    }),
  });
  assert.equal(started.ok, false);
  assert.equal(started.status?.session?.failureCode, "STARTUP_TIMEOUT");
  assert.equal(started.status?.session?.state, "failed");
});

test("an invalid provider preview host is refused before it can be embedded", async () => {
  const store = new MemoryStore();
  const provider = mockProvider({ host: "evil.example.com" });
  const started = await startRuntimeSandbox({
    client: clientStub(),
    projectId: "demo-site",
    projectType: "website",
    deps: deps(store, provider),
  });
  assert.equal(started.ok, false);
  assert.equal(started.status?.session?.failureCode, "PREVIEW_HOST_INVALID");
  assert.equal(started.status?.session?.previewUrl, null);
});

test("a concurrent start for a fresh session is busy, never a second install", async () => {
  const store = new MemoryStore();
  store.rows.push(
    baseRecord({
      state: "installing",
      sourceHash: "b".repeat(64),
      previewUrl: null,
    }),
  );
  const provider = mockProvider();
  const started = await startRuntimeSandbox({
    client: clientStub(),
    projectId: "demo-site",
    projectType: "website",
    deps: deps(store, provider),
  });
  assert.equal(started.ok, false);
  assert.equal(started.code, "RUNTIME_SANDBOX_BUSY");
  assert.equal(provider.calls.create, 0);
});

test("stop is idempotent and destroys the owned sandbox once", async () => {
  const store = new MemoryStore();
  store.rows.push(baseRecord());
  const provider = mockProvider();

  const stopped = await stopRuntimeSandbox({
    client: clientStub(),
    projectId: "demo-site",
    deps: deps(store, provider),
  });
  assert.equal(stopped.ok, true);
  assert.equal(stopped.outcome, "stopped");
  assert.equal(stopped.status?.session?.state, "stopped");
  assert.equal(provider.calls.destroy, 1);

  const again = await stopRuntimeSandbox({
    client: clientStub(),
    projectId: "demo-site",
    deps: deps(store, provider),
  });
  assert.equal(again.outcome, "already_stopped");
  assert.equal(provider.calls.destroy, 1);
});

test("sync copies only changed files into a ready sandbox and records the new hash", async () => {
  const store = new MemoryStore();
  store.rows.push(baseRecord());
  const provider = mockProvider();

  const synced = await syncRuntimeSandbox({
    client: clientStub(),
    projectId: "demo-site",
    deps: deps(store, provider),
  });
  assert.equal(synced.ok, true, synced.message ?? "");
  assert.equal(synced.outcome, "synced");
  assert.equal(provider.calls.create, 0, "sync must never create a sandbox");
  assert.equal(provider.calls.startBackground, 0, "sync must never start a server");
  assert.equal(provider.calls.write > 0, true, "changed files are copied in");
  assert.equal(store.rows[0].sourceHash, sourceHashForFiles(projectFiles()));
});

test("syncing an unchanged project is a no-op, not a rewrite", async () => {
  const store = new MemoryStore();
  store.rows.push(baseRecord({ sourceHash: sourceHashForFiles(projectFiles()) }));
  const provider = mockProvider();

  const synced = await syncRuntimeSandbox({
    client: clientStub(),
    projectId: "demo-site",
    deps: deps(store, provider),
  });
  assert.equal(synced.ok, true);
  assert.equal(synced.outcome, "reused");
  assert.equal(provider.calls.write, 0);
});

test("sync rewrites only the file whose content changed", async () => {
  const files = projectFiles();
  const fileHashes = Object.fromEntries(
    files.map((file) => [file.path, hashFileContent(file.content)]),
  );
  const changed = files.map((file) =>
    file.path === "src/App.tsx" ? { ...file, content: `${file.content}\n// changed\n` } : file,
  );
  const store = new MemoryStore();
  store.rows.push(
    baseRecord({
      sourceHash: "b".repeat(64),
      syncedPaths: files.map((file) => file.path),
      diagnostics: { fileHashes },
    }),
  );
  const provider = mockProvider();

  const synced = await syncRuntimeSandbox({
    client: clientStub(),
    projectId: "demo-site",
    deps: deps(store, provider, { files: changed }),
  });
  assert.equal(synced.ok, true, synced.message ?? "");
  assert.equal(provider.calls.write, 1, "only the changed file is copied");
  assert.equal(store.rows[0].sourceHash, sourceHashForFiles(changed));
});

test("sync refuses when there is no ready sandbox or the framework changed", async () => {
  const emptyStore = new MemoryStore();
  const emptyProvider = mockProvider();
  const missing = await syncRuntimeSandbox({
    client: clientStub(),
    projectId: "demo-site",
    deps: deps(emptyStore, emptyProvider),
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.outcome, "failed");
  assert.equal(emptyProvider.calls.write, 0);

  const store = new MemoryStore();
  store.rows.push(baseRecord());
  const provider = mockProvider();
  const nextFiles = [
    {
      path: "package.json",
      content: JSON.stringify({ dependencies: { next: "16", react: "19" } }),
    },
    { path: "app/layout.tsx", content: "export default function Layout({ children }) { return children; }\n" },
  ];
  const changed = await syncRuntimeSandbox({
    client: clientStub(),
    projectId: "demo-site",
    deps: deps(store, provider, { files: nextFiles }),
  });
  assert.equal(changed.ok, false);
  assert.match(changed.message ?? "", /framework changed/i);
  assert.equal(provider.calls.write, 0);
});

test("status reconciles an expired session and never reports it ready", async () => {
  const store = new MemoryStore();
  store.rows.push(baseRecord({ expiresAt: new Date(NOW - 1_000).toISOString() }));
  const provider = mockProvider();
  const status = await getRuntimeSandboxStatus({
    client: clientStub(),
    projectId: "demo-site",
    projectType: "website",
    deps: deps(store, provider),
  });
  assert.equal(status.session?.state, "expired");
  assert.equal(status.pending, false);
  assert.equal(provider.calls.destroy, 1);
});

test("a stopping row is never finalized by a read; the cleanup outbox owns it", async () => {
  /**
   * L6: `stopping → expired` is not a legal transition and the lifetime sweep
   * ignores `stopping`. A status read must therefore not finalize the row (or
   * probe the provider for a new state); it may only make sure the cleanup job
   * still exists.
   */
  const store = new MemoryStore();
  const row = baseRecord({
    state: "stopping",
    expiresAt: new Date(NOW - 60_000).toISOString(),
  });
  store.rows.push(row);
  const provider = mockProvider();

  const status = await getRuntimeSandboxStatus({
    client: clientStub(),
    projectId: "demo-site",
    projectType: "website",
    deps: deps(store, provider),
  });

  assert.equal(status.session?.state, "stopping");
  assert.equal(store.rows[0].state, "stopping");
  assert.equal(provider.calls.destroy, 0);
  assert.equal(provider.calls.isRunning, 0);
  assert.deepEqual(store.cleanupEnqueued, [row.id]);
});

test("status reconciles a provider-expired sandbox", async () => {
  const store = new MemoryStore();
  store.rows.push(baseRecord());
  const provider = mockProvider({ alive: false });
  const status = await getRuntimeSandboxStatus({
    client: clientStub(),
    projectId: "demo-site",
    projectType: "website",
    deps: deps(store, provider),
  });
  assert.equal(status.session?.state, "expired");
  assert.equal(status.session?.failureCode, "PROVIDER_EXPIRED");
});

test("an ownership failure from the store is reported as forbidden", async () => {
  const store = new MemoryStore();
  store.beginOverride = { ok: false, error: "You don't have access to this project.", code: "FORBIDDEN" };
  const provider = mockProvider();
  const started = await startRuntimeSandbox({
    client: clientStub(),
    projectId: "demo-site",
    projectType: "website",
    deps: deps(store, provider),
  });
  assert.equal(started.ok, false);
  assert.equal(started.code, "FORBIDDEN");
  assert.equal(provider.calls.create, 0);
});

test("the QA build is off unless separately enabled, and uses the fixed build command", async () => {
  const store = new MemoryStore();
  store.rows.push(baseRecord());
  const provider = mockProvider();

  const disabled = deps(store, provider);
  const unavailable = await runRuntimeBuildCheck({
    client: clientStub(),
    projectId: "demo-site",
    deps: disabled,
  });
  assert.equal(unavailable.status, "unavailable");
  assert.equal(provider.calls.run.length, 0);

  const enabled = deps(store, provider);
  enabled.config = { ...(enabled.config ?? config()), qaBuild: true };
  const passed = await runRuntimeBuildCheck({
    client: clientStub(),
    projectId: "demo-site",
    deps: enabled,
  });
  assert.equal(passed.status, "passed");
  assert.equal(provider.calls.run.some((line) => line === "./node_modules/.bin/vite build"), true);
  assert.equal(provider.calls.create, 0, "a build never creates a sandbox");
});

test("a stored row from another project cannot be operated by this project id", async () => {
  const store = new MemoryStore();
  store.rows.push(baseRecord({ projectId: "another-project" }));
  const provider = mockProvider();
  const stopped = await stopRuntimeSandbox({
    client: clientStub(),
    projectId: "demo-site",
    deps: deps(store, provider),
  });
  assert.equal(stopped.outcome, "already_stopped");
  assert.equal(provider.calls.destroy, 0);
});

test("server-side idle/lifetime clock makes the source hash deterministic", () => {
  const first = sourceHashForFiles(projectFiles());
  const second = sourceHashForFiles([...projectFiles()].reverse());
  assert.equal(first, second);
  assert.match(first, /^[a-f0-9]{64}$/);
  const changed = sourceHashForFiles(projectFiles({ "src/App.tsx": "changed" }));
  assert.notEqual(first, changed);
});

// ── Evidence ────────────────────────────────────────────────────────────────

test("ready runtime evidence passes install, server and readiness but not build", () => {
  const evidence = runtimeEvidenceFromRecord(baseRecord());
  assert.equal(evidence.status, "ready");
  assert.equal(evidence.checks.find((entry) => entry.id === "install")?.status, "passed");
  assert.equal(evidence.checks.find((entry) => entry.id === "dev_server")?.status, "passed");
  assert.equal(evidence.checks.find((entry) => entry.id === "readiness")?.status, "passed");
  assert.equal(evidence.checks.find((entry) => entry.id === "build")?.status, "unavailable");
  assert.match(runtimeEvidenceForPrompt(evidence) ?? "", /not a production build/i);
});

test("a failed install is a failed check and a repair summary", () => {
  const evidence = runtimeEvidenceFromRecord(
    baseRecord({
      state: "failed",
      failureCode: "INSTALL_FAILED",
      failureReason: "Dependency installation failed.",
      installMs: null,
      startupMs: null,
      port: null,
      previewUrl: null,
      logs: "npm ERR! missing",
    }),
  );
  assert.equal(evidence.status, "failed");
  assert.equal(evidence.checks.find((entry) => entry.id === "install")?.status, "failed");
  assert.match(runtimeRepairSummary(evidence) ?? "", /INSTALL_FAILED/);
  assert.match(runtimeRepairSummary(evidence) ?? "", /npm ERR!/);
});

test("runtime evidence is stale unless it ran the exact current source", () => {
  const files = projectFiles();
  const hash = sourceHashForFiles(files);
  const evidence = runtimeEvidenceFromRecord(
    baseRecord({ sourceHash: hash, state: "ready" }),
  );
  assert.equal(runtimeEvidenceMatchesSource(evidence, files), true);
  assert.equal(
    runtimeEvidenceMatchesSource(evidence, projectFiles({ "src/App.tsx": "changed" })),
    false,
  );
  assert.equal(runtimeEvidenceMatchesSource(evidence, []), false);
  assert.equal(
    runtimeEvidenceMatchesSource(runtimeEvidenceFromRecord(baseRecord({ sourceHash: null })), files),
    false,
  );
});

test("no session is unavailable, never a pass", () => {
  const checks: RuntimeCheck[] = runtimeChecksFor(null);
  assert.equal(checks.every((entry) => entry.status === "unavailable"), true);
  const evidence = runtimeEvidenceFromRecord(null);
  assert.equal(evidence.status, "unavailable");
  assert.equal(runtimeEvidenceForPrompt(evidence), null);
  assert.equal(runtimeRepairSummary(evidence), null);
});

test("the lifecycle transition table refuses fabricated jumps", () => {
  assert.equal(canTransitionRuntimeState("provisioning", "syncing"), true);
  assert.equal(canTransitionRuntimeState("starting", "ready"), true);
  assert.equal(canTransitionRuntimeState("provisioning", "ready"), false);
  assert.equal(canTransitionRuntimeState("failed", "ready"), false);
  assert.equal(canTransitionRuntimeState("stopped", "ready"), false);
});

// ── Static orchestration/route contracts ───────────────────────────────────

async function source(path: string): Promise<string> {
  return readFile(new URL(`../${path}`, import.meta.url), "utf8");
}

test("the unified generation path reads source-matched runtime evidence without controlling the sandbox", async () => {
  const runAgent = await source("src/lib/mavly/run-agent.ts");
  assert.match(runAgent, /runtimeEvidenceFromRecord/);
  assert.match(runAgent, /runtimeEvidenceMatchesSource/);
  assert.match(runAgent, /runtimeRepairSummary/);
  assert.equal(runAgent.includes("startRuntimeSandbox"), false);
  assert.equal(runAgent.includes("createRuntimeSandboxProvider"), false);
  assert.equal(runAgent.includes("runRuntimeBuildCheck"), false);
});

test("the runtime route exposes fixed actions only and never a command field", async () => {
  const route = await source("src/app/api/runtime/[projectId]/route.ts");
  assert.match(route, /action !== "start"/);
  assert.match(route, /authorizeProjectRequest/);
  assert.equal(/\b(?:command|args|cwd|envVars|sandboxId)\b\s*:/.test(route), false);
});

test("the lifecycle migration enforces transitions and the ready rule", async () => {
  const migration = await source("supabase/migrations/34_runtime_sandboxes.sql");
  assert.match(migration, /runtime_sandbox_transition_allowed/);
  assert.match(migration, /RUNTIME_STATE_TRANSITION_INVALID/);
  assert.match(migration, /state <> 'ready'/);
  assert.match(migration, /revoke insert, update, delete/i);
});

test("migration 57 adds the framework check and an owner-checked, ready-only sync RPC", async () => {
  const migration = await source("supabase/migrations/57_runtime_multi_framework.sql");
  assert.match(migration, /'react_vite', 'nextjs', 'expo_web'/);
  assert.match(migration, /create or replace function public\.sync_runtime_sandbox/);
  assert.match(migration, /runtime_sandbox_caller_owns_project/);
  assert.match(migration, /state <> 'ready'/);
  assert.match(migration, /RUNTIME_STATE_TRANSITION_INVALID/);
  assert.match(migration, /grant execute on function public\.sync_runtime_sandbox[^;]*to authenticated, service_role/i);
  assert.match(migration, /select 57/);
});

// ── Hardening: admission, stale starts, provider faults ─────────────────────

test("capacity and rate defaults are bounded and configurable", () => {
  const parsed = config();
  assert.equal(parsed.maxActiveGlobal, 20);
  assert.equal(parsed.creationsPerWindow, 10);
  assert.equal(parsed.creationWindowSeconds, 3600);
  assert.equal(parsed.createTimeoutMs, 120_000);
  assert.equal(parsed.providerOperationTimeoutMs, 20_000);
  assert.equal(parsed.sweepBudgetMs, 20_000);

  const tuned = config({
    MAVLY_RUNTIME_SANDBOX_MAX_ACTIVE_GLOBAL: "7",
    MAVLY_RUNTIME_SANDBOX_CREATIONS_PER_WINDOW: "3",
    MAVLY_RUNTIME_SANDBOX_CREATION_WINDOW_SECONDS: "120",
    MAVLY_RUNTIME_SANDBOX_PROVIDER_TIMEOUT_SECONDS: "5",
  });
  assert.equal(tuned.maxActiveGlobal, 7);
  assert.equal(tuned.creationsPerWindow, 3);
  assert.equal(tuned.creationWindowSeconds, 120);
  assert.equal(tuned.providerOperationTimeoutMs, 5_000);
});

test("a lifetime that cannot contain every bounded phase is refused", () => {
  const parsed = config({
    MAVLY_RUNTIME_SANDBOX_MAX_LIFETIME_SECONDS: "120",
    MAVLY_RUNTIME_SANDBOX_INSTALL_TIMEOUT_SECONDS: "420",
    MAVLY_RUNTIME_SANDBOX_STARTUP_TIMEOUT_SECONDS: "180",
  });
  assert.equal(parsed.problems.includes("invalid_lifetime_budget"), true);
  assert.equal(parsed.ready, false);
  assert.equal(
    runtimeLifetimeBudgetIsValid({
      maxLifetimeSeconds: 3600,
      createTimeoutMs: 120_000,
      installTimeoutMs: 120_000,
      startupTimeoutMs: 60_000,
    }),
    true,
  );
});

test("the stale-start threshold is derived from the phases, not a magic age", () => {
  const input = {
    createTimeoutMs: 120_000,
    installTimeoutMs: 120_000,
    startupTimeoutMs: 60_000,
  };
  const budget = runtimeStartBudgetMs(input);
  assert.equal(budget, 120_000 + 120_000 + 60_000 + 15_000 + 20_000);
  assert.equal(runtimeStartBudgetSeconds(input), 335);
  assert.equal(isStaleStart(new Date(NOW - 100_000).toISOString(), NOW, budget), false);
  assert.equal(isStaleStart(new Date(NOW - 400_000).toISOString(), NOW, budget), true);
  // An unknown timestamp is never stale.
  assert.equal(isStaleStart(null, NOW, budget), false);
  assert.equal(isStaleStart("not-a-date", NOW, budget), false);
});

test("a genuinely stale start is abandoned and a fresh one is not", async () => {
  const stale = new MemoryStore();
  stale.rows.push(
    baseRecord({
      state: "installing",
      sandboxId: null,
      previewUrl: null,
      updatedAt: new Date(NOW - 20 * 60_000).toISOString(),
      createdAt: new Date(NOW - 20 * 60_000).toISOString(),
    }),
  );
  const provider = mockProvider();
  const restarted = await startRuntimeSandbox({
    client: clientStub(),
    projectId: "demo-site",
    projectType: "website",
    deps: deps(stale, provider),
  });
  assert.equal(restarted.outcome, "started");
  assert.equal(provider.calls.create, 1);
  assert.equal(stale.rows[0].state, "failed");
  assert.equal(stale.rows[0].failureCode, "STALE_START");

  const fresh = new MemoryStore();
  fresh.rows.push(
    baseRecord({
      state: "installing",
      sandboxId: null,
      previewUrl: null,
      createdAt: new Date(NOW - 60 * 60_000).toISOString(),
      updatedAt: new Date(NOW - 1_000).toISOString(),
    }),
  );
  const freshProvider = mockProvider();
  const busy = await startRuntimeSandbox({
    client: clientStub(),
    projectId: "demo-site",
    projectType: "website",
    deps: deps(fresh, freshProvider),
  });
  assert.equal(busy.ok, false);
  assert.equal(busy.code, "RUNTIME_SANDBOX_BUSY");
  assert.equal(freshProvider.calls.create, 0);
});

test("a transient provider outage is reported and never destroys the row", async () => {
  const store = new MemoryStore();
  store.rows.push(baseRecord());
  const provider = mockProvider();
  provider.setRunningError("timeout");

  const status = await getRuntimeSandboxStatus({
    client: clientStub(),
    projectId: "demo-site",
    projectType: "website",
    deps: deps(store, provider),
  });
  assert.equal(status.providerHealth?.reachable, false);
  assert.equal(status.providerHealth?.errorClass, "timeout");
  assert.equal(status.session?.state, "ready");
  assert.equal(provider.calls.destroy, 0);
});

test("sync refuses a dead sandbox instead of writing into it", async () => {
  const store = new MemoryStore();
  store.rows.push(baseRecord());
  const provider = mockProvider();
  provider.setRunningError("provider_error");

  const synced = await syncRuntimeSandbox({
    client: clientStub(),
    projectId: "demo-site",
    projectType: "website",
    deps: deps(store, provider, {
      files: projectFiles({ "src/App.tsx": "export default function App() { return null; }\n// changed\n" }),
    }),
  });
  assert.equal(synced.ok, false);
  assert.equal(provider.calls.write, 0);
  assert.equal(store.rows[0].state, "ready");
});

test("a failed stale-path removal is recorded, never reported as clean", async () => {
  const store = new MemoryStore();
  store.rows.push(
    baseRecord({
      syncedPaths: ["package.json", "old.js"],
      diagnostics: { devPid: 42, egressRestricted: true },
    }),
  );
  const provider = mockProvider();
  provider.setRemoveFailures(["old.js"]);

  const synced = await syncRuntimeSandbox({
    client: clientStub(),
    projectId: "demo-site",
    projectType: "website",
    deps: deps(store, provider, {
      files: projectFiles({ "src/App.tsx": "export default function App() { return null; }\n// changed\n" }),
    }),
  });
  assert.equal(synced.ok, true);
  assert.deepEqual(store.rows[0].diagnostics.staleRemoveFailed, ["old.js"]);
  assert.deepEqual(provider.removedPaths, ["old.js"]);
});

test("the preview host must belong to the port Mavly started", () => {
  assert.equal(previewHostMatchesPort("5173-sandbox.e2b.app", 5173), true);
  assert.equal(previewHostMatchesPort("5173.e2b.app", 5173), true);
  assert.equal(previewHostMatchesPort("3000-sandbox.e2b.app", 5173), false);
  assert.equal(previewHostMatchesPort("51730-sandbox.e2b.app", 5173), false);
  assert.equal(previewHostMatchesPort("5173-sandbox.e2b.app", null), false);
  assert.equal(networkIsolationOf({ egressRestricted: true }), "restricted");
  assert.equal(networkIsolationOf({ egressRestricted: false }), "not_restricted");
  assert.equal(networkIsolationOf({}), "unknown");
});

test("a readiness redirect is followed only on the same exact provider host", () => {
  const base = "https://5173-sandbox.e2b.app/";
  assert.equal(
    readinessRedirectTarget(base, "/index.html"),
    "https://5173-sandbox.e2b.app/index.html",
  );
  assert.equal(readinessRedirectTarget(base, "https://evil.example.com/"), null);
  assert.equal(readinessRedirectTarget(base, "https://other.e2b.app/"), null);
  assert.equal(readinessRedirectTarget(base, "http://5173-sandbox.e2b.app/"), null);
  assert.equal(readinessRedirectTarget(base, "https://user:pass@5173-sandbox.e2b.app/"), null);
  assert.equal(readinessRedirectTarget(base, null), null);
});

test("non-registry dependency sources are refused before install", () => {
  const unsafe = dependencySourceProblems({
    dependencies: {
      ok: "^1.0.0",
      gitDep: "git+https://github.com/example/repo.git",
      httpDep: "https://example.com/pkg.tgz",
      fileDep: "file:../local",
      alias: "npm:real-package@^2.0.0",
    },
  });
  assert.deepEqual(unsafe.sort(), ["dependencies:fileDep", "dependencies:gitDep", "dependencies:httpDep"]);

  const refused = detectRuntimeProject(
    projectFiles({
      "package.json": JSON.stringify({
        name: "demo",
        dependencies: { react: "^19.0.0", "react-dom": "^19.0.0" },
        devDependencies: {
          vite: "^7.0.0",
          "@vitejs/plugin-react": "^4.0.0",
          evil: "git+https://github.com/example/evil.git",
        },
      }),
    }),
  );
  assert.equal(refused.supported, false);
  assert.equal(refused.reason, "unsafe_dependency_source");
});

test("migration 64 makes lifecycle writes server-only and bounds admission", async () => {
  const migration = await source("supabase/migrations/64_runtime_sandbox_hardening.sql");
  assert.match(migration, /create or replace function public\.begin_runtime_sandbox_v2/);
  assert.match(migration, /hashtextextended/);
  assert.match(migration, /RUNTIME_PLATFORM_CAPACITY/);
  assert.match(migration, /RUNTIME_SANDBOX_RATE_LIMITED/);
  assert.match(
    migration,
    /revoke all on function public\.update_runtime_sandbox\([^)]*\) from public, anon, authenticated/i,
  );
  assert.match(
    migration,
    /grant execute on function public\.update_runtime_sandbox\([^)]*\) to service_role/i,
  );
  assert.match(migration, /create or replace function public\.fail_stale_runtime_sandboxes/);
  assert.match(migration, /create or replace function public\.runtime_sandbox_cleanup_backlog/);
  assert.match(migration, /state in \('provisioning', 'syncing', 'installing', 'starting', 'ready'\)/);
  assert.match(migration, /RUNTIME_PREVIEW_INVALID/);
  assert.match(migration, /select 64/);
  // The historical migrations stay untouched.
  for (const path of [
    "supabase/migrations/34_runtime_sandboxes.sql",
    "supabase/migrations/57_runtime_multi_framework.sql",
    "supabase/migrations/58_runtime_sandbox_cleanup_reliability.sql",
  ]) {
    const text = await source(path);
    assert.equal(text.includes("64_runtime_sandbox_hardening"), false);
  }
});

// ── Startup-timeout observability (Bean House incident) ──────────────────────

function captureRuntimeEvents(
  run: () => Promise<void>,
): Promise<{ event: string; body: Record<string, unknown> }[]> {
  const lines: { event: string; body: Record<string, unknown> }[] = [];
  const original = { info: console.info, warn: console.warn, error: console.error };
  const record =
    () =>
    (...args: unknown[]) => {
      const text = args.map(String).join(" ");
      const json = text.startsWith("[runtime-sandbox] ") ? text.slice("[runtime-sandbox] ".length) : text;
      try {
        const body = JSON.parse(json) as Record<string, unknown>;
        if (typeof body.event === "string") lines.push({ event: body.event, body });
      } catch {
        // Non-event console lines are not part of the contract.
      }
    };
  console.info = record() as typeof console.info;
  console.warn = record() as typeof console.warn;
  console.error = record() as typeof console.error;
  return run().finally(() => {
    console.info = original.info;
    console.warn = original.warn;
    console.error = original.error;
  }).then(() => lines);
}

test("a readiness timeout records distinct process-started and HTTP-readiness evidence", async () => {
  const store = new MemoryStore();
  const provider = mockProvider();
  const attempts: number[] = [];
  const options = deps(store, provider, {
    probe: async () => {
      attempts.push(1);
      return { status: 503 };
    },
    startupTimeoutMs: 10,
  });
  options.traceId = "0123456789abcdef0123456789abcdef";

  let events: { event: string; body: Record<string, unknown> }[] = [];
  let started: Awaited<ReturnType<typeof startRuntimeSandbox>> | null = null;
  await captureRuntimeEvents(async () => {
    started = await startRuntimeSandbox({
      client: clientStub(),
      projectId: "demo-site",
      projectType: "website",
      deps: options,
    });
  }).then((lines) => {
    events = lines;
  });

  assert.equal(started?.ok, false);
  assert.equal(started?.status?.session?.failureCode, "STARTUP_TIMEOUT");
  assert.ok(attempts.length > 0, "the readiness probe must actually run");
  const processEvent = events.find((line) => line.event === "sandbox.server.started");
  assert.ok(processEvent, "process spawn must be observable");
  assert.equal(processEvent.body.status, "process_spawned");
  assert.equal(processEvent.body.stage, "process_start");
  const readinessEvents = events.filter((line) => line.body.stage === "readiness");
  assert.ok(readinessEvents.length > 0, "readiness failures must be observable");
  assert.equal(readinessEvents[0].body.reason, "http_503");
  assert.equal(readinessEvents[0].body.runtimePort, 5173);
  assert.equal(typeof readinessEvents[0].body.commandMs, "number");
  assert.equal(typeof readinessEvents[0].body.remainingBudgetMs, "number");
  const failure = events.find((line) => line.event === "sandbox.start_failed");
  assert.ok(failure, "the terminal failure must be observable");
  assert.equal(failure.body.errorClass, "STARTUP_TIMEOUT");
  assert.equal(failure.body.reason, "STARTUP_TIMEOUT");
  assert.equal(failure.body.healthHttpStatus, 503);
  assert.equal(failure.body.runtimePort, 5173);
});

test("a probe that never answers is distinguished from a wrong HTTP status", async () => {
  const store = new MemoryStore();
  const provider = mockProvider();
  const options = deps(store, provider, {
    probe: async () => null,
    startupTimeoutMs: 10,
  });

  let events: { event: string; body: Record<string, unknown> }[] = [];
  await captureRuntimeEvents(async () => {
    await startRuntimeSandbox({
      client: clientStub(),
      projectId: "demo-site",
      projectType: "website",
      deps: options,
    });
  }).then((lines) => {
    events = lines;
  });

  const readiness = events.find((line) => line.body.stage === "readiness");
  assert.ok(readiness);
  assert.equal(readiness.body.reason, "no_response");
  const failure = events.find((line) => line.event === "sandbox.start_failed");
  assert.ok(failure);
  assert.equal("healthHttpStatus" in failure.body, false);
});

test("readiness success is a separate event from process spawn", async () => {
  const store = new MemoryStore();
  const provider = mockProvider();
  let probeCalls = 0;
  const options = deps(store, provider, {
    probe: async () => {
      probeCalls += 1;
      return probeCalls < 2 ? { status: 503 } : { status: 200 };
    },
  });

  let events: { event: string; body: Record<string, unknown> }[] = [];
  let started: Awaited<ReturnType<typeof startRuntimeSandbox>> | null = null;
  await captureRuntimeEvents(async () => {
    started = await startRuntimeSandbox({
      client: clientStub(),
      projectId: "demo-site",
      projectType: "website",
      deps: options,
    });
  }).then((lines) => {
    events = lines;
  });

  assert.equal(started?.ok, true);
  assert.equal(started?.status?.session?.state, "ready");
  assert.ok(events.some((line) => line.event === "sandbox.server.started"));
  assert.ok(events.some((line) => line.event === "sandbox.ready"));
  assert.equal(events.some((line) => line.event === "sandbox.start_failed"), false);
});

test("a failed runtime start never deletes the generated source snapshot", async () => {
  const store = new MemoryStore();
  const provider = mockProvider();
  const files = projectFiles();
  const sourceHash = sourceHashForFiles(files);
  const started = await startRuntimeSandbox({
    client: clientStub(),
    projectId: "demo-site",
    projectType: "website",
    deps: deps(store, provider, { probe: async () => null, files, startupTimeoutMs: 5 }),
  });

  assert.equal(started.ok, false);
  assert.equal(store.rows[0].sourceHash, sourceHash);
  assert.equal(store.rows[0].state, "failed");
  assert.equal(provider.calls.destroy, 1, "only the sandbox is destroyed, never the source");
  assert.equal(provider.calls.write, 6, "the original source was synced before the failure");
});
