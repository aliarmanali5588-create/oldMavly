/**
 * ═══ LIVE RUNTIME SANDBOX — SHARED TYPES ════════════════════════════════════
 *
 * Phase 13 adds a real development server for a generated React + Vite project:
 * Mavly's authoritative `project_files` are materialized into an isolated E2B
 * sandbox, dependencies are installed, a Vite dev server is started and its
 * readiness is verified before the workspace may call it "live".
 *
 * ⚠️ THIS MODULE IS PURE AND CLIENT-SAFE. It carries the lifecycle vocabulary,
 * the durable-session view the API returns, and the lifecycle transition table.
 * It imports nothing server-only (no `node:*`, no provider SDK, no Supabase), so
 * the workspace component and the server both use the same definitions.
 *
 * ⚠️ THIS IS NOT THE VERIFICATION SANDBOX. `src/lib/sandbox/` builds a snapshot
 * in a provider microVM and records build/runtime/health checks for a run. This
 * module is the long-lived PREVIEW runtime: one sandbox per project, reused
 * across refreshes, stopped explicitly or by expiry. They share no table, no
 * lease and no state. A ready preview here is not a passed verification, and a
 * passed verification is not a running preview.
 */

/**
 * The persisted lifecycle. Every state is written by the server; no browser can
 * choose one.
 *
 *   provisioning → syncing → installing → starting → ready
 *                                              ↘ failed
 *   any active state → stopping → stopped
 *   any active state → expired (provider lifetime or idle policy elapsed)
 *
 * `ready` means only one thing: the validated dev-server process was started,
 * the provider reported the port, and a server-side readiness request to the
 * provider's preview host received a 2xx/3xx response. It is not a build pass,
 * not a correctness check and not a deployment.
 */
export const RUNTIME_SANDBOX_STATES = [
  "provisioning",
  "syncing",
  "installing",
  "starting",
  "ready",
  "stopping",
  "stopped",
  "expired",
  "failed",
] as const;

export type RuntimeSandboxState = (typeof RUNTIME_SANDBOX_STATES)[number];

/** A state whose sandbox may still be alive and therefore must be reused/stopped. */
export const ACTIVE_RUNTIME_SANDBOX_STATES: readonly RuntimeSandboxState[] = [
  "provisioning",
  "syncing",
  "installing",
  "starting",
  "ready",
  "stopping",
];

export const TERMINAL_RUNTIME_SANDBOX_STATES: readonly RuntimeSandboxState[] = [
  "stopped",
  "expired",
  "failed",
];

export function isRuntimeSandboxState(value: unknown): value is RuntimeSandboxState {
  return (
    typeof value === "string" &&
    (RUNTIME_SANDBOX_STATES as readonly string[]).includes(value)
  );
}

export function isActiveRuntimeState(state: RuntimeSandboxState): boolean {
  return ACTIVE_RUNTIME_SANDBOX_STATES.includes(state);
}

export function isTerminalRuntimeState(state: RuntimeSandboxState): boolean {
  return TERMINAL_RUNTIME_SANDBOX_STATES.includes(state);
}

/**
 * The ONLY legal transitions. A state machine that accepts anything is not a
 * state machine, and `ready` must never be reachable by a command merely being
 * submitted.
 */
const RUNTIME_TRANSITIONS: Record<RuntimeSandboxState, readonly RuntimeSandboxState[]> = {
  provisioning: ["syncing", "stopping", "failed", "expired"],
  syncing: ["installing", "stopping", "failed", "expired"],
  installing: ["starting", "stopping", "failed", "expired"],
  starting: ["ready", "stopping", "failed", "expired"],
  ready: ["stopping", "failed", "expired"],
  stopping: ["stopped", "failed"],
  stopped: [],
  expired: [],
  failed: [],
};

export function canTransitionRuntimeState(
  from: RuntimeSandboxState,
  to: RuntimeSandboxState,
): boolean {
  if (from === to) return true;
  return RUNTIME_TRANSITIONS[from].includes(to);
}

/**
 * The runtime profiles this deployment actually executes. Every member has a
 * fixed server-side command and a real detection contract; adding a name here
 * without both would be a claim, not a capability.
 *
 *   · `react_vite` — a React + Vite web app (root index.html entry).
 *   · `nextjs`     — a Next.js App Router project.
 *   · `expo_web`   — an Expo + React Native Web project rendered in the browser.
 *
 * A native Android project is NOT a member: it keeps the Android workspace and
 * can never be started as a web runtime.
 */
export const RUNTIME_FRAMEWORKS = ["react_vite", "nextjs", "expo_web"] as const;
export type RuntimeFramework = (typeof RUNTIME_FRAMEWORKS)[number];

export function isRuntimeFramework(value: unknown): value is RuntimeFramework {
  return typeof value === "string" && (RUNTIME_FRAMEWORKS as readonly string[]).includes(value);
}

/** Human label shared by the workspace and server diagnostics. */
export function runtimeFrameworkLabel(framework: RuntimeFramework | null): string {
  switch (framework) {
    case "react_vite":
      return "React + Vite";
    case "nextjs":
      return "Next.js";
    case "expo_web":
      return "Expo + React Native Web";
    default:
      return "Unsupported";
  }
}

/** Why a project cannot be previewed live. Each reason has its own copy in the UI. */
export type RuntimeUnsupportedReason =
  | "android_project"
  /** No saved files at all: nothing has been generated/imported yet. */
  | "no_project_files"
  /** A static HTML project. It has no package.json BY DESIGN, so none is missing. */
  | "static_site"
  /** A manifest exists, but only under a subdirectory (an imported monorepo/folder). */
  | "nested_package_json"
  | "missing_package_json"
  | "invalid_package_json"
  | "missing_react_dependency"
  | "missing_vite_dependency"
  | "missing_index_html"
  | "missing_entry_module"
  | "unsupported_package_manager"
  | "unsupported_framework"
  /** A dependency points at a git/HTTP/file source the runtime will not install. */
  | "unsafe_dependency_source"
  /** An Expo project whose declared entry point or app config is incomplete. */
  | "missing_expo_entry"
  /** An Expo project that only targets native platforms (no React Native Web). */
  | "expo_web_unsupported"
  | "too_many_files";

export interface RuntimeProjectSupport {
  supported: boolean;
  framework: RuntimeFramework | null;
  /** `null` when supported; otherwise the exact reason the UI may display. */
  reason: RuntimeUnsupportedReason | null;
  /** Plain-language detail, safe to show. Never contains file content. */
  detail: string | null;
  /** Server-only validation facts; never sent to the browser directly. */
  entryHtml: string | null;
  hasLockfile: boolean;
  /**
   * True when package.json names a dependency that a committed lockfile does
   * not cover. `npm ci` refuses that tree, so the isolated install uses
   * `npm install` instead; scripts stay disabled in both cases.
   */
  lockfileStale: boolean;
  hasViteConfig: boolean;
  /**
   * Package scripts Mavly will NOT execute but the Security Agent may review:
   * pre/post-install hooks and a `dev` script that is not a plain Vite command.
   */
  scriptWarnings: string[];
}

// ── Provider-neutral operations ──────────────────────────────────────────────

export type RuntimeProviderErrorCode =
  | "not_configured"
  | "not_found"
  | "timeout"
  | "rate_limited"
  | "invalid_input"
  | "provider_error";

export interface RuntimeProviderError {
  code: RuntimeProviderErrorCode;
  /** Sanitized. Never a provider body, request headers or API key. */
  message: string;
}

export type RuntimeProviderResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: RuntimeProviderError };

export function runtimeProviderError(
  code: RuntimeProviderErrorCode,
  message: string,
): RuntimeProviderError {
  return { code, message };
}

/**
 * Explicit success guard. This project compiles with `strictNullChecks: false`,
 * so a bare `if (!result.ok)` does not narrow the union.
 */
export function isRuntimeProviderOk<T>(
  result: RuntimeProviderResult<T>,
): result is { ok: true; value: T } {
  return result.ok === true;
}

/**
 * A structured command. Callers never pass browser input: every command is
 * produced by `policy.ts` from a fixed operation, and arguments are a fixed
 * vector plus a numeric port. The adapter still shell-quotes every argument.
 */
export interface RuntimeCommandSpec {
  command: string;
  args: readonly string[];
  cwd: string;
  timeoutMs: number;
}

export interface RuntimeCommandOutcome {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
}

export interface RuntimeBackgroundHandle {
  pid: number;
}

export interface RuntimeCreateOptions {
  template: string;
  timeoutMs: number;
  metadata: Record<string, string>;
  /**
   * Provider-side idempotency key. A request that times out locally can still
   * create a sandbox; a later bounded lookup uses this key to adopt ONLY that
   * creation instead of starting a second one.
   */
  idempotencyKey: string;
  /** Metadata the late-create lookup must match before adopting a sandbox. */
  adoptionMetadata: Record<string, string>;
  /** Provider creation deadline; the lookup starts only after this elapses. */
  createTimeoutMs: number;
}

/** The typed provider surface. One vendor (E2B) is implemented behind it. */
export interface RuntimeSandboxProvider {
  readonly name: "e2b";
  create(options: RuntimeCreateOptions): Promise<RuntimeProviderResult<{ sandboxId: string }>>;
  connect(
    sandboxId: string,
    options?: { timeoutMs?: number },
  ): Promise<RuntimeProviderResult<{ sandboxId: string }>>;
  isRunning(sandboxId: string): Promise<RuntimeProviderResult<boolean>>;
  writeFiles(
    sandboxId: string,
    directory: string,
    files: readonly { path: string; content: string }[],
  ): Promise<RuntimeProviderResult<{ written: number }>>;
  removeFiles(
    sandboxId: string,
    directory: string,
    paths: readonly string[],
  ): Promise<RuntimeProviderResult<{ removed: number; failed?: string[] }>>;
  run(
    sandboxId: string,
    command: RuntimeCommandSpec,
  ): Promise<RuntimeProviderResult<RuntimeCommandOutcome>>;
  startBackground(
    sandboxId: string,
    command: RuntimeCommandSpec,
    logPath: string,
  ): Promise<RuntimeProviderResult<RuntimeBackgroundHandle>>;
  killProcess(sandboxId: string, pid: number): Promise<RuntimeProviderResult<boolean>>;
  listProcesses(
    sandboxId: string,
  ): Promise<RuntimeProviderResult<{ pid: number; command: string }[]>>;
  readText(
    sandboxId: string,
    path: string,
    maxBytes: number,
  ): Promise<RuntimeProviderResult<string | null>>;
  /** The provider's externally reachable host for one port. */
  previewHost(sandboxId: string, port: number): Promise<RuntimeProviderResult<string>>;
  /**
   * Deny outbound traffic after installation. The dev server serves inbound
   * requests; it has no legitimate reason to reach the internet, so the runtime
   * is isolated from the network once dependencies exist.
   */
  denyEgress(sandboxId: string): Promise<RuntimeProviderResult<void>>;
  setLifetime(sandboxId: string, timeoutMs: number): Promise<RuntimeProviderResult<void>>;
  destroy(sandboxId: string): Promise<RuntimeProviderResult<"deleted" | "absent">>;
}

// ── Durable session view ────────────────────────────────────────────────────

export interface RuntimeSandboxRecord {
  id: string;
  projectId: string;
  runId: string | null;
  provider: "e2b";
  /** Provider reference (not a credential); the owner API does not return it. */
  sandboxId: string | null;
  framework: RuntimeFramework;
  state: RuntimeSandboxState;
  sourceHash: string | null;
  syncedPaths: string[];
  port: number | null;
  previewUrl: string | null;
  failureCode: string | null;
  failureReason: string | null;
  /** Bounded, redacted terminal output. Owner-visible. */
  logs: string;
  diagnostics: Record<string, unknown>;
  installMs: number | null;
  startupMs: number | null;
  commandCount: number;
  maxLifetimeSeconds: number;
  createdAt: string;
  updatedAt: string;
  lastActivityAt: string;
  expiresAt: string;
  stoppedAt: string | null;
}

/** What the authenticated browser may see. No provider id, no tokens. */
export interface RuntimeSandboxView {
  id: string;
  state: RuntimeSandboxState;
  framework: RuntimeFramework;
  port: number | null;
  /** The provider preview host, already validated server-side. */
  previewUrl: string | null;
  failureCode: string | null;
  failureReason: string | null;
  /** Bounded and redacted on the server before it is stored. */
  logs: string;
  checks: RuntimeCheck[];
  /**
   * Whether outbound egress was actually denied. `unknown` when no sandbox
   * exists or the provider never reported a result. A preview is never described
   * as network-isolated when this is not `restricted`.
   */
  networkIsolation: "restricted" | "not_restricted" | "unknown";
  installMs: number | null;
  startupMs: number | null;
  createdAt: string;
  updatedAt: string;
  lastActivityAt: string;
  expiresAt: string;
}

export interface RuntimeCheck {
  id: "install" | "dev_server" | "readiness" | "build";
  label: string;
  status: "passed" | "failed" | "pending" | "unavailable" | "skipped";
  detail: string | null;
}

/**
 * Automated recovery state for a terminal live preview.
 *
 * The workspace uses this only to decide whether to ask again later; the server
 * owns every attempt. `exhausted` is a real stop, not a spinner: nothing will be
 * retried until the source changes or the owner asks once more.
 */
export interface RuntimeAutoRecoveryView {
  status: "scheduled" | "waiting" | "exhausted";
  /** Automatic attempts already spent on the current source state. */
  attempt: number;
  maxAttempts: number;
  /** Wait before the next automatic attempt, when one is scheduled. */
  retryAfterMs: number | null;
  /** Stable machine reason; never a provider message. */
  reason: string | null;
  /** Plain-language explanation safe to show in the workspace. */
  message: string | null;
}

/** The GET answer. `available: false` means the UI must keep the static preview. */
export interface RuntimeSandboxStatus {
  capability: {
    available: boolean;
    /** Stable reason code; `null` when available. */
    reason: string | null;
    /** Actionable sentence for the workspace, never a secret. */
    message: string | null;
    provider: "e2b" | null;
    framework: RuntimeFramework | null;
  };
  support: {
    supported: boolean;
    reason: RuntimeUnsupportedReason | null;
    detail: string | null;
  };
  session: RuntimeSandboxView | null;
  /** True when a start/stop request is already durably in flight. */
  pending: boolean;
  /**
   * Automated recovery, present only while a terminal session still has a
   * future (scheduled/waiting) or has given up (exhausted). `null`/absent means
   * no recovery is involved.
   */
  autoRecovery?: RuntimeAutoRecoveryView | null;
  /**
   * Provider reachability observed during this read, or `null` when no provider
   * probe was possible. A transient outage is reported here and NEVER converted
   * into a "healthy" answer or a destroyed sandbox.
   */
  providerHealth?: {
    reachable: boolean;
    errorClass: string | null;
  } | null;
}

export interface RuntimeEvidence {
  status: "ready" | "failed" | "unavailable";
  state: RuntimeSandboxState | null;
  framework: RuntimeFramework | null;
  port: number | null;
  /** The source state this session actually ran; used to reject stale evidence. */
  sourceHash: string | null;
  checks: RuntimeCheck[];
  /** Sanitized, bounded diagnostic lines. */
  diagnostics: string[];
  failureCode: string | null;
  observedAt: string;
}

export function runtimeCapabilityReasonMessage(reason: string | null): string | null {
  switch (reason) {
    case "disabled":
      return "Live runtime previews are switched off for this deployment.";
    case "project_not_enabled":
      return "Live runtime previews are restricted by this deployment's project list.";
    case "misconfigured":
      return "Live runtime previews are enabled but not fully configured. An operator must finish the provider setup.";
    case "migration_required":
      return "Live runtime previews need migrations 34, 57, 58 and 64. Apply them in order before enabling the runtime.";
    case "unsupported_project_type":
      return "Live runtime previews are available for website projects only.";
    default:
      return reason ? "Live runtime previews are unavailable." : null;
  }
}
