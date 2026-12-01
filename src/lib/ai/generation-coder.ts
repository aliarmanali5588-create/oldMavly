/**
 * ═══ SERVER-OWNED FRONTEND / BACKEND CODER EXECUTION ════════════════════════
 *
 * `coder-routing.ts` decides which surfaces a task *should* use. This module is
 * the narrow execution authority inside the existing `generateApp` engine: it
 * turns already-sanitized manifest paths into one approved Coder model per
 * provider batch.
 *
 * It never reads client input, never resolves a model from the prompt, and never
 * creates a second generation engine. Every assignment comes from the fixed
 * frontend/backend constants in `agent-models.ts`; an unknown or mismatched
 * role/model pair is refused, and a mixed batch is partitioned into sequential
 * homogeneous batches so no two models can write the same response.
 *
 * Pure: no network, no clock, no database.
 */

import {
  BACKEND_CODER_MODEL_ID,
  FRONTEND_CODER_MODEL_ID,
  agentAiModelById,
} from "@/lib/ai/agent-models";
import {
  DEFAULT_BYTES_PER_TOKEN,
  estimateFileOutputTokens,
  usableOutputTokens,
} from "@/lib/generation/file-output-budget";
import { ENGINEERING_MODEL, type AiModel } from "./models";

export type GenerationProfile = "website" | "expo" | "android";
export type CoderExecutionSurface = "frontend" | "backend";
export type CoderExecutionRole = "frontend_coder" | "backend_coder";
export type CoderExecutionPhase = "batch" | "repair";

export interface CoderExecutionAssignment {
  surface: CoderExecutionSurface;
  modelId: string;
  model: AiModel;
  role: CoderExecutionRole;
  /** Stable migration-32 task key; the phase is derived at the call site. */
  surfaceTask: "generation:frontend" | "generation:backend";
}

export interface CoderExecutionBatch<T> {
  entries: readonly T[];
  assignment: CoderExecutionAssignment;
}

export type CoderPartitionFailureReason =
  | "empty_batch"
  | "mixed_assignment"
  | "unauthorized_assignment";

export type CoderPartitionResult<T> =
  | { ok: true; groups: T[][] }
  | { ok: false; reason: CoderPartitionFailureReason };

interface PlannedEntry {
  path: string;
  estimatedBytes?: number;
}

const DEFAULT_ENTRY_BYTES = 8_000;

const BACKEND_SEGMENTS = new Set([
  "api",
  "server",
  "db",
  "database",
  "migrations",
  "migration",
  "supabase",
  "workers",
  "worker",
  "jobs",
  "auth",
  "payments",
  "integrations",
  "functions",
]);

const FRONTEND_SEGMENTS = new Set([
  "app",
  "pages",
  "components",
  "component",
  "styles",
  "style",
  "public",
  "ui",
  "views",
  "screens",
]);

const FRONTEND_EXTENSION = /\.(tsx|jsx|css|scss|sass|less|html|vue|svelte)$/i;
const BACKEND_EXTENSION = /\.(sql|prisma)$/i;
const SHARED_CONFIG =
  /(^|\/)(package\.json|package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|tsconfig[^/]*\.json|next\.config\.[cm]?[jt]s|vite\.config\.[cm]?[jt]s|tailwind\.config\.[cm]?[jt]s|postcss\.config\.[cm]?[jt]s|expo\.config\.[cm]?[jt]s|app\.json|app\.config\.[cm]?[jt]s|gradle[^/]*|settings\.gradle\.kts|build\.gradle\.kts|AndroidManifest\.xml|README\.md)$/i;

function normalizedSegments(path: string): string[] {
  return path
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .split("/")
    .filter((segment) => segment.length > 0 && segment !== ".");
}

function hasApiPrefix(segments: readonly string[]): boolean {
  const parts = segments[0] === "src" ? segments.slice(1) : segments;
  if (parts[0] === "api") return true;
  return (
    parts.length >= 2 &&
    (parts[0] === "app" || parts[0] === "pages") &&
    parts[1] === "api"
  );
}

/**
 * Path evidence only. Prose in the prompt is deliberately absent: the manifest
 * has already been validated and sanitized, so its paths are the authority for
 * which model may write a file. Ambiguity and Android always stay on the
 * canonical engineering model.
 */
export function coderSurfaceForPath(path: string, profile: GenerationProfile): CoderExecutionSurface {
  if (profile === "android") return "backend";

  const segments = normalizedSegments(path);
  if (segments.length === 0) return "backend";
  if (hasApiPrefix(segments)) return "backend";

  const root = segments[0] === "src" ? segments[1] : segments[0];
  const nested = segments[0] === "src" ? segments[2] : segments[1];
  if (
    (root && BACKEND_SEGMENTS.has(root)) ||
    (root === "lib" && nested === "server") ||
    BACKEND_EXTENSION.test(path)
  ) {
    return "backend";
  }
  if (SHARED_CONFIG.test(path)) return "backend";

  if (
    (root && FRONTEND_SEGMENTS.has(root)) ||
    FRONTEND_EXTENSION.test(path)
  ) {
    return "frontend";
  }
  return "backend";
}

/**
 * Exact, one-way role/model authorization. A frontend batch may use ONLY the
 * approved frontend model; a backend batch may use ONLY the canonical
 * engineering model. No environment variable, prompt word or client field can
 * widen this table.
 */
export function approveCoderAssignment(
  role: string,
  modelId: string,
): boolean {
  if (role === "frontend_coder") return modelId === FRONTEND_CODER_MODEL_ID;
  if (role === "backend_coder") return modelId === BACKEND_CODER_MODEL_ID;
  return false;
}

export function coderTaskKeyFor(
  assignment: Pick<CoderExecutionAssignment, "surfaceTask">,
  phase: CoderExecutionPhase,
): string {
  return `${assignment.surfaceTask}:${phase}`;
}

function assignmentFor(
  surface: CoderExecutionSurface,
  modelId: string,
): CoderExecutionAssignment | null {
  const role: CoderExecutionRole = surface === "frontend" ? "frontend_coder" : "backend_coder";
  if (!approveCoderAssignment(role, modelId)) return null;
  const model = agentAiModelById(modelId);
  if (!model) return null;
  return {
    surface,
    modelId,
    model,
    role,
    surfaceTask: surface === "frontend" ? "generation:frontend" : "generation:backend",
  };
}

function backendAssignment(): CoderExecutionAssignment | null {
  return assignmentFor("backend", BACKEND_CODER_MODEL_ID);
}

function frontendAssignment(): CoderExecutionAssignment | null {
  return assignmentFor("frontend", FRONTEND_CODER_MODEL_ID);
}

function bytesOf(entry: PlannedEntry): number {
  const value = entry.estimatedBytes;
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : DEFAULT_ENTRY_BYTES;
}

function modelCanCarryFile(model: AiModel, entry: PlannedEntry): boolean {
  const usable = usableOutputTokens(model.maxOutputTokens);
  const needed = estimateFileOutputTokens(
    { path: entry.path, estimatedBytes: bytesOf(entry) },
    { modelMaxOutputTokens: model.maxOutputTokens },
  );
  return needed <= usable;
}

/**
 * A group ceiling derived from the same output budget the provider call uses.
 *
 * ⚠️ `usableOutputTokens` IS ALREADY NET OF THE RESPONSE ENVELOPE. Subtracting
 * `DEFAULT_OVERHEAD_TOKENS` again here double-charged the envelope and shrank
 * every coder group below what its own request could carry.
 */
export function maxGroupBytesForCoderModel(model: AiModel): number {
  const usable = usableOutputTokens(model.maxOutputTokens);
  return Math.max(1, Math.floor(usable * DEFAULT_BYTES_PER_TOKEN));
}

/**
 * Resolve the single approved assignment for a homogeneous manifest group.
 * A mixed group is a refusal, not a guess: the caller partitions it first.
 */
export function resolveCoderBatchAssignment(
  entries: readonly PlannedEntry[],
  profile: GenerationProfile,
):
  | { ok: true; assignment: CoderExecutionAssignment }
  | { ok: false; reason: "empty_batch" | "mixed_assignment" | "unauthorized_assignment" } {
  if (entries.length === 0) return { ok: false, reason: "empty_batch" };

  const desired = entries.map((entry): CoderExecutionAssignment | null => {
    if (coderSurfaceForPath(entry.path, profile) !== "frontend") return backendAssignment();
    const frontend = frontendAssignment();
    /**
     * A missing catalog entry is a configuration failure, NOT permission to
     * silently send a frontend file to another model. Only the explicit,
     * size-based decision below may keep a file on the canonical model.
     */
    if (!frontend) return null;
    return modelCanCarryFile(frontend.model, entry) ? frontend : backendAssignment();
  });
  if (desired.some((assignment) => assignment === null)) {
    return { ok: false, reason: "unauthorized_assignment" };
  }
  // The guard above is a runtime fact; this predicate makes it a type fact too.
  const assignments = desired.filter(
    (assignment): assignment is CoderExecutionAssignment => assignment !== null,
  );

  const first = assignments[0]!;
  for (const assignment of assignments) {
    if (assignment.modelId !== first.modelId || assignment.surface !== first.surface) {
      return { ok: false, reason: "mixed_assignment" };
    }
    if (!approveCoderAssignment(assignment.role, assignment.modelId)) {
      return { ok: false, reason: "unauthorized_assignment" };
    }
  }
  return { ok: true, assignment: first };
}

/**
 * Partition an existing validated batch into sequential homogeneous groups.
 * Order is preserved, so the caller's checkpoint order and resume semantics are
 * unchanged. No file is assigned to two groups.
 */
export function partitionCoderBatch<T extends PlannedEntry>(
  entries: readonly T[],
  profile: GenerationProfile,
): CoderPartitionResult<T> {
  const groups: T[][] = [];
  let current: T[] = [];
  let currentKey = "";
  let currentBytes = 0;

  const flush = (): void => {
    if (current.length > 0) groups.push(current);
    current = [];
    currentKey = "";
    currentBytes = 0;
  };

  for (const entry of entries) {
    const result = resolveCoderBatchAssignment([entry], profile);
    if (result.ok === false) {
      // An unknown surface or a missing approved catalog entry is a refusal.
      // There is no second model to fall back to; letting the run continue on
      // DeepSeek would misattribute a frontend file and hide a config error.
      // Return a typed result so the sole caller can produce a normal generation
      // failure instead of letting a raw Error escape the engine.
      return { ok: false, reason: result.reason };
    }
    const assignment = result.assignment;
    const key = `${assignment.surface}:${assignment.modelId}`;
    const size = bytesOf(entry);
    if (
      current.length > 0 &&
      (key !== currentKey || currentBytes + size > maxGroupBytesForCoderModel(assignment.model))
    ) {
      flush();
    }
    current.push(entry);
    currentKey = key;
    currentBytes += size;
  }
  flush();
  return { ok: true, groups };
}

/**
 * The role that authored a batch, used only for attribution and authorization.
 *
 * ⚠️ THE MODEL ID IS NO LONGER A DISCRIMINATOR. Both coder surfaces execute on
 * the canonical engineering model, so `modelId` alone cannot say which surface
 * a batch belonged to — inferring it would label every frontend batch a backend
 * batch. The surface is therefore an explicit argument, and the model id is
 * validated against that surface's approval rather than used to guess it.
 */
export function coderExecutionIdentityForModel(
  modelId: string,
  surface: CoderExecutionSurface,
): { role: CoderExecutionRole; taskKey: string } | null {
  const role: CoderExecutionRole =
    surface === "frontend" ? "frontend_coder" : "backend_coder";
  if (!approveCoderAssignment(role, modelId)) return null;
  return {
    role,
    taskKey: surface === "frontend" ? "generation:frontend:batch" : "generation:backend:batch",
  };
}

export const CANONICAL_GENERATION_MODEL = ENGINEERING_MODEL;
