/**
 * ═══ CRON DECLARATION VALIDATION AND NEXT-RUN CALCULATION (PURE) ════════════
 *
 * Supports the standard five fields (`minute hour day-of-month month
 * day-of-week`) with `*`, lists, ranges and `/step`. Named days/months, `?`,
 * `L`, `W` and `#` are refused rather than guessed.
 *
 * ⚠️ TIME ZONES ARE REAL. A candidate UTC minute is formatted into the declared
 * IANA zone with `Intl.DateTimeFormat`; the schedule is matched against those
 * local components. Iteration is bounded (31 days by default) so an expression
 * that never occurs cannot hang a request.
 *
 * ⚠️ THIS MODULE DOES NOT SCHEDULE ANYTHING. It validates declarations and
 * computes the next occurrence for display/manual execution. There is no
 * in-memory timer here.
 */

export interface CronFields {
  minute: ReadonlySet<number>;
  hour: ReadonlySet<number>;
  dayOfMonth: ReadonlySet<number>;
  month: ReadonlySet<number>;
  dayOfWeek: ReadonlySet<number>;
  dayOfMonthRestricted: boolean;
  dayOfWeekRestricted: boolean;
}

export type CronParseResult =
  | { ok: true; fields: CronFields }
  | { ok: false; error: string };

const WEEKDAYS: Record<string, number> = {
  Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6,
};

function parseInteger(raw: string, min: number, max: number): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const value = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(value) || value < min || value > max) return null;
  return value;
}

function parseField(
  raw: string,
  min: number,
  max: number,
  sundayAlias: boolean,
): { ok: true; values: Set<number>; restricted: boolean } | { ok: false } {
  const values = new Set<number>();
  const text = raw.trim();
  if (!text) return { ok: false };

  for (const segment of text.split(",")) {
    const part = segment.trim();
    if (!part) return { ok: false };

    const [rangePart, stepPart, extra] = part.split("/");
    if (extra !== undefined) return { ok: false };

    let step = 1;
    if (stepPart !== undefined) {
      const parsedStep = parseInteger(stepPart, 1, max);
      if (parsedStep === null) return { ok: false };
      step = parsedStep;
    }

    let start: number;
    let end: number;
    if (rangePart === "*") {
      start = min;
      end = max;
    } else if (rangePart.includes("-")) {
      const [rawStart, rawEnd, rangeExtra] = rangePart.split("-");
      if (rangeExtra !== undefined) return { ok: false };
      const parsedStart = parseInteger(rawStart, min, max);
      const parsedEnd = parseInteger(rawEnd, min, max);
      if (parsedStart === null || parsedEnd === null || parsedStart > parsedEnd) {
        return { ok: false };
      }
      start = parsedStart;
      end = parsedEnd;
    } else {
      const single = parseInteger(rangePart, min, max);
      if (single === null) return { ok: false };
      start = single;
      // A bare value with a step ("5/10") means 5,15,25… as cron implementations
      // commonly read it; refuse it instead of inventing a meaning.
      if (stepPart !== undefined) return { ok: false };
      end = single;
    }

    for (let value = start; value <= end; value += step) {
      const normalized = sundayAlias && value === 7 ? 0 : value;
      values.add(normalized);
    }
  }

  if (values.size === 0) return { ok: false };
  return { ok: true, values, restricted: text !== "*" };
}

export function parseCronExpression(expression: string): CronParseResult {
  if (typeof expression !== "string") {
    return { ok: false, error: "Cron expression must be text." };
  }
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5) {
    return {
      ok: false,
      error: "Cron expression must have five fields: minute hour day-of-month month day-of-week.",
    };
  }

  const minute = parseField(parts[0], 0, 59, false);
  const hour = parseField(parts[1], 0, 23, false);
  const dayOfMonth = parseField(parts[2], 1, 31, false);
  const month = parseField(parts[3], 1, 12, false);
  const dayOfWeek = parseField(parts[4], 0, 7, true);

  if (!minute.ok || !hour.ok || !dayOfMonth.ok || !month.ok || !dayOfWeek.ok) {
    return {
      ok: false,
      error: "Cron expression contains an unsupported value. Use *, lists, ranges and /step.",
    };
  }

  return {
    ok: true,
    fields: {
      minute: minute.values,
      hour: hour.values,
      dayOfMonth: dayOfMonth.values,
      month: month.values,
      dayOfWeek: dayOfWeek.values,
      dayOfMonthRestricted: dayOfMonth.restricted,
      dayOfWeekRestricted: dayOfWeek.restricted,
    },
  };
}

export function isValidTimeZone(timeZone: string): boolean {
  if (typeof timeZone !== "string" || timeZone.trim().length === 0) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

interface LocalParts {
  minute: number;
  hour: number;
  day: number;
  month: number;
  weekday: number;
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  const existing = formatterCache.get(timeZone);
  if (existing) return existing;
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    weekday: "short",
  });
  formatterCache.set(timeZone, formatter);
  return formatter;
}

export function localParts(date: Date, timeZone: string): LocalParts | null {
  try {
    const parts = formatterFor(timeZone).formatToParts(date);
    const lookup = new Map(parts.map((part) => [part.type, part.value]));
    const minute = Number(lookup.get("minute"));
    const hour = Number(lookup.get("hour"));
    const day = Number(lookup.get("day"));
    const month = Number(lookup.get("month"));
    const weekday = WEEKDAYS[lookup.get("weekday") ?? ""];
    if (
      !Number.isInteger(minute) || !Number.isInteger(hour) ||
      !Number.isInteger(day) || !Number.isInteger(month) ||
      weekday === undefined
    ) {
      return null;
    }
    return { minute, hour, day, month, weekday };
  } catch {
    return null;
  }
}

export function cronMatches(fields: CronFields, at: Date, timeZone: string): boolean {
  const local = localParts(at, timeZone);
  if (!local) return false;
  if (!fields.minute.has(local.minute)) return false;
  if (!fields.hour.has(local.hour)) return false;
  if (!fields.month.has(local.month)) return false;

  const dom = fields.dayOfMonth.has(local.day);
  const dow = fields.dayOfWeek.has(local.weekday);

  // Standard cron: when both day fields are restricted, either may match.
  if (fields.dayOfMonthRestricted && fields.dayOfWeekRestricted) return dom || dow;
  if (fields.dayOfMonthRestricted) return dom;
  if (fields.dayOfWeekRestricted) return dow;
  return true;
}

/**
 * The next matching minute strictly after `from`, or `null` when the schedule
 * does not occur within the bounded window.
 */
export function nextCronOccurrence(
  expression: string | CronFields,
  timeZone: string,
  from: Date = new Date(),
  maxDays = 31,
): Date | null {
  if (!isValidTimeZone(timeZone)) return null;
  const parsed = typeof expression === "string" ? parseCronExpression(expression) : { ok: true as const, fields: expression };
  if (parsed.ok === false) return null;

  const limit = Math.min(Math.max(Math.floor(maxDays), 1), 90) * 24 * 60;
  // Move to the next whole minute; a cron tick at 09:00:30 belongs to 09:01.
  const start = new Date(from.getTime());
  start.setUTCSeconds(0, 0);
  start.setUTCMinutes(start.getUTCMinutes() + 1);

  for (let offset = 0; offset < limit; offset += 1) {
    const candidate = new Date(start.getTime() + offset * 60_000);
    if (cronMatches(parsed.fields, candidate, timeZone)) return candidate;
  }
  return null;
}

/** A short, safe description for an owner-facing API. */
export function describeCron(expression: string, timeZone: string): string {
  const next = nextCronOccurrence(expression, timeZone);
  return next
    ? `Next run ${next.toISOString()} (${timeZone})`
    : `No occurrence within 31 days (${timeZone})`;
}
