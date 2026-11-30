/**
 * ═══ DEPLOYMENT PROVIDER CONTRACT ═══════════════════════════════════════════
 *
 * The seam between Mavly's deployment service and whichever provider actually
 * runs a customer application. Today that is Railway, exclusively.
 *
 * ── WHY THIS EXISTS ─────────────────────────────────────────────────────────
 *
 * Before this module, every caller imported Railway functions directly, so
 * "which provider" was baked into the call graph. Adding a second provider would
 * have meant editing every call site and every route. This module makes the
 * provider a value, not an import.
 *
 * ── WHAT IT DELIBERATELY DOES NOT DO ────────────────────────────────────────
 *
 * It is NOT a second deployment engine. The Railway implementation delegates to
 * the existing, fenced `customer-hosting` service — the same code that already
 * publishes, reconciles and rolls back. This layer normalizes *shape*, not
 * *behaviour*.
 *
 * ── CAPABILITIES ARE DECLARED, NOT ASSUMED ──────────────────────────────────
 *
 * A provider publishes a `DeploymentCapabilities` record. A caller that needs
 * logs asks `capabilities.logs.build` and gets a truthful `false` rather than an
 * exception or an empty array that reads like "no logs". This is the difference
 * between "this provider cannot do that" and "this provider did it and there was
 * nothing to show".
 *
 * ⚠️ NOTHING HERE CLAIMS UNIVERSAL PROVIDER SUPPORT. Vercel customer hosting is
 * retired in this repository and is not implemented behind this interface.
 */

import type { RailwayConfig } from "@/lib/hosting/railway/config";

/** The providers Mavly can actually run a customer application on. */
export type DeploymentProviderId = "railway";

/**
 * A capability is one of three things, and the distinction matters:
 *
 *   · `supported`   — implemented and reachable for this deployment;
 *   · `unsupported` — the provider has no such operation at all;
 *   · `conditional` — the provider has it, but this specific deployment may not
 *                     qualify (expired image retention, wrong lifecycle state).
 *                     `reason` says what the condition is.
 */
export type CapabilityState = "supported" | "unsupported" | "conditional";

export interface Capability {
  state: CapabilityState;
  /** Why it is conditional or unsupported. Never shown as a success message. */
  reason?: string;
}

function supported(): Capability {
  return { state: "supported" };
}

function unsupported(reason: string): Capability {
  return { state: "unsupported", reason };
}

function conditional(reason: string): Capability {
  return { state: "conditional", reason };
}

/**
 * Every capability the deployment UI or service may ask about.
 *
 * ⚠️ `health.providerNative` is `unsupported` for Railway and that is not a gap to
 * paper over: Railway exposes no health-check resource, so Mavly's own HTTPS probe
 * is the only health evidence that exists. Reporting it as supported would let the
 * UI claim a provider-verified health state that was never verified.
 */
export interface DeploymentCapabilities {
  provision: Capability;
  deploy: Capability;
  redeploy: Capability;
  restart: Capability;
  rollback: Capability;
  cancel: Capability;
  stop: Capability;
  logs: {
    build: Capability;
    runtime: Capability;
    http: Capability;
  };
  environments: {
    /** Can a second, independent environment be created for preview/staging? */
    create: Capability;
    /** Does deleting an environment also delete its deployments? */
    delete: Capability;
  };
  domains: {
    custom: Capability;
    /** Does the provider report its own DNS-record state for a custom domain? */
    dnsRecords: Capability;
    /** Does the provider report certificate issuance? */
    certificate: Capability;
  };
  health: {
    /** A provider-native health-check resource. */
    providerNative: Capability;
    /** Mavly's own HTTPS probe — always available, it is ours. */
    httpProbe: Capability;
  };
  usage: {
    /** Per-deployment provider cost. */
    cost: Capability;
    /** Provider-reported resource limits. */
    limits: Capability;
  };
  /** Staged (uncommitted) variable changes. */
  stagedVariables: Capability;
}

/**
 * Railway's declared capabilities, each traceable to a documented operation.
 *
 * Source: Railway public API cookbook, retrieved 2026-11-30. Where Railway has no
 * documented operation, the capability says so.
 */
export const RAILWAY_CAPABILITIES: DeploymentCapabilities = {
  provision: supported(),
  deploy: supported(),
  redeploy: supported(),
  restart: supported(),
  rollback: conditional(
    "Railway can roll back only to a deployment it still retains an image for. " +
      "Eligibility is read from the deployment's own canRollback flag, never assumed from history.",
  ),
  cancel: conditional("Railway cancels only a deployment that is queued or building."),
  stop: supported(),
  logs: {
    build: supported(),
    runtime: supported(),
    http: supported(),
  },
  environments: {
    create: supported(),
    delete: conditional(
      "Deleting a Railway environment also deletes every deployment in it. " +
        "Production environments are refused before this is reached.",
    ),
  },
  domains: {
    custom: supported(),
    dnsRecords: supported(),
    certificate: supported(),
  },
  health: {
    providerNative: unsupported(
      "Railway exposes no health-check resource. Mavly's HTTPS probe is the only health evidence.",
    ),
    httpProbe: supported(),
  },
  usage: {
    cost: unsupported(
      "Railway's public API exposes no per-deployment cost. Only counts and durations can be reported.",
    ),
    limits: supported(),
  },
  stagedVariables: supported(),
};

/** True when a capability can be used right now without further qualification. */
export function isCapabilityAvailable(capability: Capability): boolean {
  return capability.state === "supported";
}

/**
 * True when a capability exists but the caller must check a per-deployment
 * condition first (rollback eligibility, lifecycle state).
 */
export function isCapabilityConditional(capability: Capability): boolean {
  return capability.state === "conditional";
}

/** The provider's own words for why something is not available. */
export function capabilityRefusal(capability: Capability, fallback: string): string {
  return capability.reason ?? fallback;
}

// ── Normalized results ──────────────────────────────────────────────────────

/**
 * A provider failure, normalized.
 *
 * ⚠️ `message` is already sanitized. A provider error string can contain a token,
 * an internal id or a repository URL; nothing raw crosses this boundary.
 */
export interface ProviderFailure {
  ok: false;
  /** Stable, provider-independent code the UI and API branch on. */
  code: ProviderFailureCode;
  /** Bounded, redacted, user-safe text. */
  message: string;
  /** HTTP status the Mavly API should answer with. */
  status: number;
  /** Whether retrying the same operation could plausibly succeed. */
  retryable: boolean;
}

export type ProviderFailureCode =
  | "PROVIDER_NOT_CONFIGURED"
  | "PROVIDER_UNAUTHORIZED"
  | "PROVIDER_RATE_LIMITED"
  | "PROVIDER_TIMEOUT"
  | "PROVIDER_UNAVAILABLE"
  | "PROVIDER_REJECTED"
  | "NOT_FOUND"
  | "NOT_ELIGIBLE"
  | "INVALID_STATE"
  | "CAPABILITY_UNSUPPORTED";

export type ProviderResult<T> = { ok: true; data: T } | ProviderFailure;

export function isProviderFailure<T>(result: ProviderResult<T>): result is ProviderFailure {
  return result.ok === false;
}

export function providerOk<T>(data: T): ProviderResult<T> {
  return { ok: true, data };
}

export function providerFailure(
  code: ProviderFailureCode,
  message: string,
  status: number,
  retryable = false,
): ProviderFailure {
  return { ok: false, code, message, status, retryable };
}

// ── Normalized deployment view ──────────────────────────────────────────────

/**
 * Mavly's own deployment states.
 *
 * These are NOT Railway's statuses. Railway's vocabulary (`BUILDING`, `SUCCESS`,
 * `CRASHED`, `SLEEPING`, …) is provider-specific and changes without notice; this
 * union is the contract the UI and the database use.
 *
 * ⚠️ `active` means Mavly verified it: provider success AND routing AND
 * certificate AND a passing HTTPS probe. A provider `SUCCESS` alone maps to
 * `deploying`, never to `active`.
 */
export type NormalizedDeploymentState =
  | "queued"
  | "preparing"
  | "building"
  | "deploying"
  | "health_check"
  | "active"
  | "failed"
  | "cancelled"
  | "rolling_back"
  | "rolled_back"
  | "stopped"
  | "removed";

export interface NormalizedDeployment {
  provider: DeploymentProviderId;
  /** Provider's deployment id. Never accepted from a client. */
  providerDeploymentId: string;
  state: NormalizedDeploymentState;
  /** The provider's raw status, kept for diagnostics. Never shown as Mavly state. */
  providerStatus: string | null;
  url: string | null;
  createdAt: string | null;
  canRedeploy: boolean | null;
  canRollback: boolean | null;
}

/**
 * Map a Railway status string to a Mavly state.
 *
 * ⚠️ AN UNKNOWN STATUS IS NOT AN ERROR AND NOT A SUCCESS. Railway adds statuses
 * without a version bump. An unrecognized value maps to `deploying` — "in flight,
 * not yet verified" — which is the only claim that stays true whatever the
 * provider meant. It never maps to `active`.
 */
export function normalizeRailwayState(
  providerStatus: string | null,
): NormalizedDeploymentState {
  if (!providerStatus) return "deploying";
  switch (providerStatus.toUpperCase()) {
    case "QUEUED":
    case "WAITING":
      return "queued";
    case "BUILDING":
      return "building";
    case "DEPLOYING":
      return "deploying";
    case "SUCCESS":
      /**
       * Provider success is NOT Mavly `active`. Routing, certificate and the HTTPS
       * probe still have to pass; `evaluateHostingLifecycle` decides `active`.
       */
      return "deploying";
    case "FAILED":
    case "CRASHED":
      return "failed";
    case "SLEEPING":
      return "stopped";
    case "REMOVED":
      return "removed";
    case "SKIPPED":
      return "cancelled";
    default:
      return "deploying";
  }
}

/** Normalize one Railway deployment detail into the provider-independent shape. */
export function normalizeRailwayDeployment(
  detail: {
    id: string;
    status: string;
    createdAt: string | null;
    url: string | null;
    canRedeploy: boolean | null;
    canRollback: boolean | null;
  },
): NormalizedDeployment {
  return {
    provider: "railway",
    providerDeploymentId: detail.id,
    state: normalizeRailwayState(detail.status),
    providerStatus: detail.status,
    url: detail.url,
    createdAt: detail.createdAt,
    canRedeploy: detail.canRedeploy,
    canRollback: detail.canRollback,
  };
}

// ── The provider interface ──────────────────────────────────────────────────

/** What a provider needs to act. Never a browser-supplied value. */
export interface ProviderContext {
  /** Server-only provider configuration. */
  railway: RailwayConfig;
}

/**
 * The operations a deployment provider may implement.
 *
 * Every method returns `ProviderResult`, so a caller never sees a provider
 * exception or a provider response shape. A method that the provider cannot
 * implement returns `CAPABILITY_UNSUPPORTED` rather than throwing.
 *
 * ⚠️ This interface is intentionally narrow. It does not expose "create a
 * service" or "attach a variable" as free-standing operations, because those are
 * steps inside the existing publish pipeline and must not be callable out of
 * order by a route.
 */
export interface DeploymentProvider {
  readonly id: DeploymentProviderId;
  readonly capabilities: DeploymentCapabilities;

  /** One deployment, including provider-declared rollback/redeploy eligibility. */
  getDeployment(
    context: ProviderContext,
    providerDeploymentId: string,
  ): Promise<ProviderResult<NormalizedDeployment>>;

  /** Deployments for one service/environment, newest first. */
  listDeployments(
    context: ProviderContext,
    input: {
      providerProjectId: string;
      providerServiceId: string;
      providerEnvironmentId: string;
      limit?: number;
      successfulOnly?: boolean;
    },
  ): Promise<ProviderResult<NormalizedDeployment[]>>;

  /** Build logs for one deployment. Redaction happens above this layer. */
  getBuildLogs(
    context: ProviderContext,
    input: { providerDeploymentId: string; limit?: number },
  ): Promise<ProviderResult<ProviderLogEntry[]>>;

  /** Runtime logs for one deployment. Redaction happens above this layer. */
  getRuntimeLogs(
    context: ProviderContext,
    input: {
      providerDeploymentId: string;
      limit?: number;
      filter?: string;
      startDate?: string;
      endDate?: string;
    },
  ): Promise<ProviderResult<ProviderLogEntry[]>>;

  /** Rebuild and redeploy. Distinct from restart and from rollback. */
  redeploy(
    context: ProviderContext,
    providerDeploymentId: string,
  ): Promise<ProviderResult<{ providerDeploymentId: string; state: NormalizedDeploymentState }>>;

  /** Restart the running image. Distinct from redeploy and from rollback. */
  restart(
    context: ProviderContext,
    providerDeploymentId: string,
  ): Promise<ProviderResult<{ accepted: true }>>;

  /** Roll back to a specific deployment. Eligibility is checked by the caller. */
  rollback(
    context: ProviderContext,
    providerDeploymentId: string,
  ): Promise<ProviderResult<{ providerDeploymentId: string }>>;

  /** Cancel a queued or building deployment. */
  cancel(
    context: ProviderContext,
    providerDeploymentId: string,
  ): Promise<ProviderResult<{ accepted: true }>>;

  /** Stop a running deployment without deleting it. */
  stop(
    context: ProviderContext,
    providerDeploymentId: string,
  ): Promise<ProviderResult<{ accepted: true }>>;

  /** Create an environment, optionally cloning another's variables. */
  createEnvironment(
    context: ProviderContext,
    input: {
      providerProjectId: string;
      name: string;
      sourceEnvironmentId?: string;
      ephemeral?: boolean;
    },
  ): Promise<ProviderResult<{ providerEnvironmentId: string; name: string }>>;

  /** Delete an environment and, with it, every deployment inside it. */
  deleteEnvironment(
    context: ProviderContext,
    providerEnvironmentId: string,
  ): Promise<ProviderResult<{ deleted: true }>>;
}

/** One log line, normalized. `message` is UNREDACTED at this layer. */
export interface ProviderLogEntry {
  timestamp: string;
  message: string;
  severity: string;
}
