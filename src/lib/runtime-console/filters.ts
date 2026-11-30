/**
 * ═══ RUNTIME CONSOLE FILTERS ═════════════════════════════════════════════════
 *
 * Pure, shared between the API (server-side narrowing) and the client (instant
 * filtering of the already-loaded window). A filter never changes what is
 * persisted; it only selects which stored events are shown.
 */

import type {
  RuntimeEvent,
  RuntimeEventStatus,
  RuntimeSeverity,
} from "./contract";
import { RUNTIME_EVENT_STATUSES, RUNTIME_SEVERITIES } from "./contract";

export interface RuntimeEventFilters {
  severities: RuntimeSeverity[];
  eventTypes: string[];
  stages: string[];
  agents: string[];
  providers: string[];
  models: string[];
  statuses: RuntimeEventStatus[];
  query: string;
  from: string | null;
  to: string | null;
}

export const EMPTY_RUNTIME_FILTERS: RuntimeEventFilters = {
  severities: [],
  eventTypes: [],
  stages: [],
  agents: [],
  providers: [],
  models: [],
  statuses: [],
  query: "",
  from: null,
  to: null,
};

const MAX_LIST = 12;
const MAX_TOKEN = 64;
const MAX_QUERY = 200;

function listItems(value: string): string[] {
  return value
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item.length > 0 && item.length <= MAX_TOKEN)
    .slice(0, MAX_LIST);
}

function known<T extends string>(values: string[], allowed: readonly T[]): T[] {
  return values.filter((value): value is T => (allowed as readonly string[]).includes(value));
}

function isoOrNull(value: string | null): string | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
}

/**
 * Parse user-facing query parameters. Unknown values are dropped, not silently
 * treated as "everything", so an unsupported severity cannot widen a query.
 */
export function parseRuntimeFilters(params: URLSearchParams): RuntimeEventFilters {
  const multi = (name: string): string[] => {
    const combined: string[] = [];
    for (const value of params.getAll(name)) combined.push(...listItems(value));
    return combined.slice(0, MAX_LIST);
  };

  const severityValues = known(multi("severity"), RUNTIME_SEVERITIES);
  const statusValues = known(multi("status"), RUNTIME_EVENT_STATUSES);

  return {
    severities: severityValues,
    eventTypes: multi("type"),
    stages: multi("stage"),
    agents: multi("agent"),
    providers: multi("provider"),
    models: multi("model"),
    statuses: statusValues,
    query: (params.get("q") ?? "").trim().slice(0, MAX_QUERY).toLowerCase(),
    from: isoOrNull(params.get("from")),
    to: isoOrNull(params.get("to")),
  };
}

function matchesList(selected: string[], value: string | null): boolean {
  if (selected.length === 0) return true;
  if (!value) return false;
  return selected.includes(value.toLowerCase());
}

function searchable(event: RuntimeEvent): string {
  return [
    event.eventName,
    event.eventType,
    event.stage,
    event.agent,
    event.provider,
    event.model,
    event.status,
    event.errorCode,
    event.messageKey,
    event.requestId,
    event.attemptId,
  ]
    .filter((value): value is string => typeof value === "string" && value.length > 0)
    .join(" ")
    .toLowerCase();
}

/** Deterministic, case-insensitive matching against one event. */
export function matchesRuntimeFilters(event: RuntimeEvent, filters: RuntimeEventFilters): boolean {
  if (filters.severities.length > 0 && !filters.severities.includes(event.severity)) return false;
  if (filters.statuses.length > 0 && !filters.statuses.includes(event.status)) return false;
  if (filters.eventTypes.length > 0) {
    const name = event.eventName.toLowerCase();
    const type = event.eventType.toLowerCase();
    if (!filters.eventTypes.some((value) => name === value || type === value || name.startsWith(`${value}.`))) {
      return false;
    }
  }
  if (!matchesList(filters.stages, event.stage)) return false;
  if (!matchesList(filters.agents, event.agent)) return false;
  if (!matchesList(filters.providers, event.provider)) return false;
  if (!matchesList(filters.models, event.model)) return false;

  if (filters.from) {
    const occurred = Date.parse(event.timestamp);
    if (Number.isNaN(occurred) || occurred < Date.parse(filters.from)) return false;
  }
  if (filters.to) {
    const occurred = Date.parse(event.timestamp);
    if (Number.isNaN(occurred) || occurred > Date.parse(filters.to)) return false;
  }
  if (filters.query && !searchable(event).includes(filters.query)) return false;
  return true;
}

export function filterRuntimeEvents(
  events: readonly RuntimeEvent[],
  filters: RuntimeEventFilters,
): RuntimeEvent[] {
  return events.filter((event) => matchesRuntimeFilters(event, filters));
}

/** A filter is "active" when it narrows the default view. */
export function hasActiveRuntimeFilters(filters: RuntimeEventFilters): boolean {
  return (
    filters.severities.length > 0 ||
    filters.statuses.length > 0 ||
    filters.eventTypes.length > 0 ||
    filters.stages.length > 0 ||
    filters.agents.length > 0 ||
    filters.providers.length > 0 ||
    filters.models.length > 0 ||
    filters.query.length > 0 ||
    filters.from !== null ||
    filters.to !== null
  );
}
