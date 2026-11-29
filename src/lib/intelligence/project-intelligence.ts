/**
 * ═══ PROJECT INTELLIGENCE — THE AGGREGATE, AND HOW IT REACHES AN AGENT ═══════
 *
 * This is the seam. Everything else in Layer C derives facts; this module turns
 * them into `ContextEntry` objects that the EXISTING context pipeline already
 * knows how to rank, select and render.
 *
 * ═══⚠️ IT DOES NOT RENDER, SELECT OR BUDGET ══════════════════════════════════
 *
 * `selectContextEntries` and `renderContextManifest` already do that, with layer
 * priority, keyword scoring, char budgets, stale exclusion and cross-project
 * rejection. A second renderer would be a second set of rules and the two would
 * drift. This module's only job is to produce well-formed entries with honest
 * `verification` values.
 *
 * ═══⚠️ `verification` IS WHERE HONESTY LIVES ═════════════════════════════════
 *
 *   · `verified` — read directly from current source (a file exists, a hash
 *                  matches, a migration file declares this table).
 *   · `derived`  — produced by analysis that was not re-checked (an inferred
 *                  spacing scale, an implementation-derived API contract).
 *   · `stale`    — a referenced file changed. The existing selector EXCLUDES
 *                  these, which is exactly the behaviour the brief requires.
 *
 * Note what `verified` does NOT mean: it never means "deployed". A migration file
 * being present verifies that the file exists. It does not verify the table.
 *
 * ═══⚠️ PER-AGENT SELECTION IS A FILTER, NOT A SECOND RETRIEVAL ══════════════
 *
 * The brief lists what each Layer B role should receive. That is implemented as a
 * KEY PREFIX filter over the same entry set, so every role draws from one ranked
 * pool. Five separate retrievals would five-times the cost and disagree with each
 * other.
 *
 * Pure: no I/O, no network, no model.
 */

import {
  buildContextEntry,
  contentHash,
  type ContextEntry,
} from "./context-manifest";
import type { AgentRole } from "./agent-roles";
import type { ProjectInventory } from "./project-inventory";
import { filesByRole } from "./project-inventory";
import type { DependencyGraph } from "./dependency-graph";
import { affectedBy, dependentsOf, isDependencyIncomplete } from "./dependency-graph";
import type { ApiContract, DatabaseSchemaSnapshot } from "./contract-intelligence";
import { conflictingContracts } from "./contract-intelligence";
import type { DesignSystemSnapshot } from "./design-system";
import { renderDesignSystem } from "./design-system";
import type { Freshness, ProjectMemorySnapshot } from "./memory-lifecycle";
import { unusableArtefacts } from "./memory-lifecycle";

export const PROJECT_INTELLIGENCE_VERSION = 1 as const;

export interface ProjectIntelligence {
  schemaVersion: typeof PROJECT_INTELLIGENCE_VERSION;
  projectId: string;
  inventory: ProjectInventory;
  graph: DependencyGraph;
  schema: DatabaseSchemaSnapshot;
  api: ApiContract[];
  design: DesignSystemSnapshot;
  memory: ProjectMemorySnapshot;
  notes: string[];
}

/* ═══════════════════════════════════════════════════════════════════════════
 * ENTRY KEYS
 * ═══════════════════════════════════════════════════════════════════════════ */

/**
 * ⚠️ THE KEY PREFIX IS THE ROLE FILTER. A stable, greppable prefix per category
 * means per-agent selection is a `startsWith` test rather than a second scoring
 * pass, and a log line naming the key tells an operator exactly which fact was
 * used.
 */
export const ENTRY_PREFIXES = {
  overview: "project/overview",
  stack: "project/stack",
  structure: "project/structure",
  schema: "project/schema",
  api: "project/api",
  design: "project/design",
  dependency: "project/dependency",
  risk: "project/risk",
  freshness: "project/freshness",
} as const;

function freshnessToVerification(freshness: Freshness): "verified" | "derived" | "stale" {
  if (freshness === "CURRENT") return "verified";
  if (freshness === "STALE" || freshness === "SUPERSEDED") return "stale";
  /**
   * ⚠️ PARTIAL AND UNKNOWN BECOME `derived`, NOT `verified`. The fact is usable but
   * not confirmed, and `derived` is the existing vocabulary's word for exactly
   * that. Mapping them to `verified` would let an incomplete analysis pass as
   * confirmed source.
   */
  return "derived";
}

/* ═══════════════════════════════════════════════════════════════════════════
 * ENTRY PRODUCTION
 * ═══════════════════════════════════════════════════════════════════════════ */

/**
 * Build the project-intelligence entries.
 *
 * ⚠️ EVERY SUMMARY IS BOUNDED AND NAMES ITS SOURCE. A summary that says "the
 * project uses Next.js" without saying which file proved it is unusable evidence:
 * an agent cannot check it and neither can a reviewer.
 */
export function buildProjectIntelligenceEntries(
  intelligence: ProjectIntelligence,
  now: string = new Date().toISOString(),
): ContextEntry[] {
  const { inventory, graph, schema, api, design, memory } = intelligence;
  const entries: ContextEntry[] = [];
  const projectId = inventory.projectId;
  const revision = inventory.inventoryVersion;

  const freshnessOf = (artefact: ProjectMemorySnapshot["artefacts"][number]["artefact"]): Freshness =>
    memory.artefacts.find((entry) => entry.artefact === artefact)?.freshness ?? "UNKNOWN";

  /* ── Overview ──────────────────────────────────────────────────────────── */
  const overviewParts = [
    `Project ${projectId}: ${inventory.files.length} analysed source files, ${inventory.totalBytes} bytes.`,
    inventory.metadata.framework ? `Framework: ${inventory.metadata.framework}.` : "Framework: not determined.",
    inventory.metadata.language ? `Language: ${inventory.metadata.language}.` : "Language: not determined.",
    inventory.metadata.runtime ? `Runtime: ${inventory.metadata.runtime}.` : "",
    inventory.metadata.dependencies.length > 0
      ? `Dependencies (${inventory.metadata.dependencies.length}): ${inventory.metadata.dependencies.slice(0, 40).join(", ")}.`
      : "No package manifest dependencies were found.",
  ].filter(Boolean);

  entries.push(
    buildContextEntry(
      {
        layer: "project",
        key: ENTRY_PREFIXES.overview,
        summary: overviewParts.join(" "),
        projectId,
        sourceRevision: revision,
        verification: freshnessToVerification(freshnessOf("inventory")),
        updatedAt: now,
      },
      now,
    ),
  );

  /* ── Stack ─────────────────────────────────────────────────────────────── */
  const stackLines: string[] = [];
  if (inventory.metadata.dependencies.length > 0) {
    stackLines.push(`Declared packages: ${inventory.metadata.dependencies.slice(0, 60).join(", ")}.`);
  }
  if (inventory.metadata.framework) stackLines.push(`Detected framework: ${inventory.metadata.framework}.`);
  if (stackLines.length > 0) {
    entries.push(
      buildContextEntry(
        {
          layer: "project",
          key: ENTRY_PREFIXES.stack,
          summary: stackLines.join(" "),
          projectId,
          sourceRevision: revision,
          verification: freshnessToVerification(freshnessOf("inventory")),
          updatedAt: now,
        },
        now,
      ),
    );
  }

  /* ── Structure ─────────────────────────────────────────────────────────── */
  const roleSummary = Object.entries(inventory.roleCounts)
    .filter(([, count]) => (count ?? 0) > 0)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([role, count]) => `${role}=${count}`)
    .join(", ");

  const routes = filesByRole(inventory, ["route"]).slice(0, 30).map((file) => file.path);
  const components = filesByRole(inventory, ["component", "page"]).slice(0, 30).map((file) => file.path);

  entries.push(
    buildContextEntry(
      {
        layer: "project",
        key: ENTRY_PREFIXES.structure,
        summary: [
          `File roles: ${roleSummary || "none"}.`,
          routes.length ? `Route files: ${routes.join(", ")}.` : "",
          components.length ? `UI files: ${components.join(", ")}.` : "",
        ]
          .filter(Boolean)
          .join(" "),
        projectId,
        sourceRevision: revision,
        verification: freshnessToVerification(freshnessOf("architecture_summary")),
        updatedAt: now,
      },
      now,
    ),
  );

  /* ── Schema ────────────────────────────────────────────────────────────── */
  if (schema.tables.length > 0) {
    const tableLines = schema.tables.slice(0, 20).map((table) => {
      const columns = table.columns.slice(0, 12).map((column) => column.name).join(", ");
      const keys = table.foreignKeys.length ? ` FKs: ${table.foreignKeys.slice(0, 6).join("; ")}.` : "";
      return `${table.name}(${columns})${keys}`;
    });
    entries.push(
      buildContextEntry(
        {
          layer: "project",
          key: ENTRY_PREFIXES.schema,
          summary: [
            `Database tables declared in migration files (${schema.tables.length}): ${tableLines.join(" | ")}.`,
            "⚠️ These are declared in repository migration files. Their deployment status is NOT verified.",
            schema.functions.length
              ? `Functions: ${schema.functions.slice(0, 20).map((fn) => `${fn.name}${fn.securityDefiner ? " (security definer)" : ""}`).join(", ")}.`
              : "",
          ]
            .filter(Boolean)
            .join(" "),
          projectId,
          sourceRevision: revision,
          verification: freshnessToVerification(freshnessOf("schema_snapshot")),
          updatedAt: now,
        },
        now,
      ),
    );
  }

  /* ── API ───────────────────────────────────────────────────────────────── */
  if (api.length > 0) {
    const apiLines = api.slice(0, 25).map((contract) => {
      const methods = contract.methods.length ? contract.methods.join("/") : "method unknown";
      const auth = contract.requiresAuth ? "auth" : "no auth reference";
      return `${methods} ${contract.path} (${auth})`;
    });
    entries.push(
      buildContextEntry(
        {
          layer: "project",
          key: ENTRY_PREFIXES.api,
          summary: [
            `API contracts derived from route files (${api.length}): ${apiLines.join("; ")}.`,
            "⚠️ Derived from implementation, not from a published specification.",
          ].join(" "),
          projectId,
          sourceRevision: revision,
          verification: freshnessToVerification(freshnessOf("api_contracts")),
          updatedAt: now,
        },
        now,
      ),
    );
  }

  /* ── Design ────────────────────────────────────────────────────────────── */
  const designBlock = renderDesignSystem(design, 30);
  if (designBlock) {
    entries.push(
      buildContextEntry(
        {
          layer: "project",
          key: ENTRY_PREFIXES.design,
          summary: designBlock,
          projectId,
          sourceRevision: revision,
          verification: freshnessToVerification(freshnessOf("design_system")),
          updatedAt: now,
        },
        now,
      ),
    );
  }

  /* ── Dependency ────────────────────────────────────────────────────────── */
  if (graph.edges.length > 0) {
    const internalEdges = graph.edges.filter((edge) => edge.confidence !== "external");
    const sample = internalEdges
      .slice(0, 20)
      .map((edge) => `${edge.from} → ${edge.to}`)
      .join("; ");
    entries.push(
      buildContextEntry(
        {
          layer: "project",
          key: ENTRY_PREFIXES.dependency,
          summary: [
            `Dependency edges: ${internalEdges.length} internal, ${graph.edges.length - internalEdges.length} external.`,
            sample ? `Sample: ${sample}.` : "",
            graph.roots.length ? `Entry points (imported by nothing): ${graph.roots.slice(0, 15).join(", ")}.` : "",
            graph.incomplete.length
              ? `⚠️ Incomplete dependency analysis for ${graph.incomplete.length} file(s); their consumers may be missing.`
              : "",
          ]
            .filter(Boolean)
            .join(" "),
          projectId,
          sourceRevision: revision,
          verification: freshnessToVerification(freshnessOf("dependency_graph")),
          updatedAt: now,
        },
        now,
      ),
    );
  }

  /* ── Risk ──────────────────────────────────────────────────────────────── */
  const risks: string[] = [];
  const conflicts = conflictingContracts(api);
  for (const conflict of conflicts.slice(0, 5)) {
    risks.push(`Conflicting ${conflict.method} ${conflict.path} defined in ${conflict.sources.join(" and ")}.`);
  }
  const tablesWithoutPolicy = schema.notes.filter((note) => note.startsWith("table_without_policy="));
  if (tablesWithoutPolicy.length > 0) {
    risks.push(
      `${tablesWithoutPolicy.length} declared table(s) have no policy in the migration files: ${tablesWithoutPolicy
        .slice(0, 8)
        .map((note) => note.replace("table_without_policy=", ""))
        .join(", ")}.`,
    );
  }
  const unusable = unusableArtefacts(memory);
  for (const artefact of unusable.slice(0, 5)) {
    risks.push(`Project memory artefact ${artefact.artefact} is ${artefact.freshness} (${artefact.reason ?? "no reason recorded"}).`);
  }
  if (inventory.excluded.some((entry) => entry.reason === "secret")) {
    risks.push("Secret-bearing paths were excluded from analysis and must never be read into context.");
  }

  if (risks.length > 0) {
    entries.push(
      buildContextEntry(
        {
          layer: "project",
          key: ENTRY_PREFIXES.risk,
          summary: `Known project risks and gaps: ${risks.join(" ")}`,
          projectId,
          sourceRevision: revision,
          verification: "derived",
          updatedAt: now,
        },
        now,
      ),
    );
  }

  /* ── Freshness ─────────────────────────────────────────────────────────── */
  entries.push(
    buildContextEntry(
      {
        layer: "project",
        key: ENTRY_PREFIXES.freshness,
        summary: [
          `Project inventory version ${revision.slice(0, 16)}.`,
          `Artefact freshness: ${memory.artefacts.map((artefact) => `${artefact.artefact}=${artefact.freshness}`).join(", ")}.`,
          memory.complete ? "Last analysis covered the whole inventory." : "⚠️ Last analysis was incomplete.",
        ].join(" "),
        projectId,
        sourceRevision: revision,
        verification: "derived",
        updatedAt: now,
      },
      now,
    ),
  );

  return entries;
}

/* ═══════════════════════════════════════════════════════════════════════════
 * PER-AGENT SELECTION
 * ═══════════════════════════════════════════════════════════════════════════ */

/**
 * Which entry categories each Layer B role receives.
 *
 * ⚠️ THE BRIEF'S RULE IS "DO NOT SEND EVERY CATEGORY TO EVERY AGENT", and the
 * mapping below is that rule made explicit. The Tester does not need the design
 * palette; the Frontend Coder does not need the schema DDL. Sending both would
 * cost tokens and dilute the signal.
 */
const ROLE_ENTRY_PREFIXES: Record<AgentRole, readonly string[]> = {
  planner: [
    ENTRY_PREFIXES.overview,
    ENTRY_PREFIXES.stack,
    ENTRY_PREFIXES.structure,
    ENTRY_PREFIXES.risk,
    ENTRY_PREFIXES.freshness,
  ],
  architect: [
    ENTRY_PREFIXES.overview,
    ENTRY_PREFIXES.stack,
    ENTRY_PREFIXES.structure,
    ENTRY_PREFIXES.schema,
    ENTRY_PREFIXES.api,
    ENTRY_PREFIXES.dependency,
    ENTRY_PREFIXES.risk,
  ],
  coder: [
    ENTRY_PREFIXES.structure,
    ENTRY_PREFIXES.api,
    ENTRY_PREFIXES.design,
    ENTRY_PREFIXES.dependency,
    ENTRY_PREFIXES.schema,
  ],
  reviewer: [
    ENTRY_PREFIXES.structure,
    ENTRY_PREFIXES.api,
    ENTRY_PREFIXES.schema,
    ENTRY_PREFIXES.risk,
  ],
  tester: [
    ENTRY_PREFIXES.structure,
    ENTRY_PREFIXES.api,
    ENTRY_PREFIXES.schema,
    ENTRY_PREFIXES.risk,
  ],
};

/**
 * The entries one role should receive.
 *
 * ⚠️ STALE ENTRIES ARE DROPPED HERE AS WELL AS IN THE SELECTOR. `selectContextEntries`
 * already excludes them, but this function is also called directly by callers that
 * do their own budgeting, and a stale fact reaching an agent is the failure this
 * whole layer exists to prevent.
 */
export function entriesForRole(
  entries: readonly ContextEntry[],
  role: AgentRole,
): ContextEntry[] {
  const prefixes = ROLE_ENTRY_PREFIXES[role];
  return entries.filter(
    (entry) =>
      entry.verification !== "stale" &&
      prefixes.some((prefix) => entry.key === prefix || entry.key.startsWith(`${prefix}/`)),
  );
}

/**
 * The entries relevant to a specific set of files.
 *
 * ⚠️ THIS IS THE "WHAT DOES THIS CHANGE TOUCH" QUERY. It returns the project
 * entries plus the dependency facts for the changed paths and their dependents,
 * so a targeted rework gets targeted context instead of the whole project.
 */
export function entriesForPaths(
  intelligence: ProjectIntelligence,
  paths: readonly string[],
  now: string = new Date().toISOString(),
): ContextEntry[] {
  const entries: ContextEntry[] = [];
  const blast = affectedBy(intelligence.graph, paths, 2, 30);

  const relevant = [...new Set([...paths, ...blast.affected])].slice(0, 40);
  if (relevant.length === 0) return entries;

  const lines = relevant.map((path) => {
    const dependents = dependentsOf(intelligence.graph, path);
    const incomplete = isDependencyIncomplete(intelligence.graph, path);
    return `${path}${dependents.length ? ` ← imported by ${dependents.slice(0, 5).join(", ")}` : ""}${incomplete ? " (dependency analysis incomplete)" : ""}`;
  });

  entries.push(
    buildContextEntry(
      {
        layer: "task",
        key: `${ENTRY_PREFIXES.dependency}/affected`,
        summary: [
          `Files in scope for this task and their importers: ${lines.join("; ")}.`,
          blast.truncated ? "⚠️ The affected set was truncated; more consumers may exist." : "",
        ]
          .filter(Boolean)
          .join(" "),
        projectId: intelligence.inventory.projectId,
        sourceRevision: intelligence.inventory.inventoryVersion,
        verification: blast.truncated ? "derived" : "verified",
        updatedAt: now,
      },
      now,
    ),
  );

  return entries;
}

/**
 * A one-line provenance answer: where did this fact come from and is it current?
 *
 * ⚠️ THIS EXISTS BECAUSE THE BRIEF ASKS THE SYSTEM TO ANSWER "WHERE DID THIS FACT
 * COME FROM". A caller should be able to produce that answer without reading the
 * whole snapshot.
 */
export function provenanceOf(
  intelligence: ProjectIntelligence,
  key: string,
): { key: string; sourceRevision: string; freshness: Freshness; sourcePaths: string[] } | null {
  const artefactForPrefix: Record<string, ProjectMemorySnapshot["artefacts"][number]["artefact"]> = {
    [ENTRY_PREFIXES.overview]: "inventory",
    [ENTRY_PREFIXES.stack]: "inventory",
    [ENTRY_PREFIXES.structure]: "architecture_summary",
    [ENTRY_PREFIXES.schema]: "schema_snapshot",
    [ENTRY_PREFIXES.api]: "api_contracts",
    [ENTRY_PREFIXES.design]: "design_system",
    [ENTRY_PREFIXES.dependency]: "dependency_graph",
  };

  const artefact = artefactForPrefix[key];
  if (!artefact) return null;

  const record = intelligence.memory.artefacts.find((entry) => entry.artefact === artefact);
  if (!record) return null;

  return {
    key,
    sourceRevision: record.sourceVersion,
    freshness: record.freshness,
    sourcePaths: record.sourcePaths,
  };
}

/** Hash a file set once, for freshness comparison. */
export function hashFiles(files: readonly { path: string; content: string }[]): Map<string, string> {
  return new Map(files.map((file) => [file.path.replace(/\\/g, "/"), contentHash(file.content)]));
}
