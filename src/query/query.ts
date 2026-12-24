/**
 * The query core (ADR-0001 D3 allowlist, D5): reads the cache, expands,
 * filters and sorts. It knows nothing about MCP or syncing.
 */
import { setImmediate as nextTurn } from "node:timers/promises";
import type { Cache, CachedCalendar, CachedResource } from "../cache/cache.js";
import {
  type Extent,
  expandIcs,
  type Failures,
  mayOverlap,
  type Occurrence,
  type Window,
} from "../recurrence/expand.js";

/** One occurrence, as every read tool returns it (ADR-0001 D4). */
export interface BrokerEvent extends Omit<Occurrence, "startMs" | "endMs"> {
  calendarId: string;
  calendarName: string;
  href: string;
  etag: string;
}

/** The client's allowlist names it, but it isn't there, so nor is its name. */
export interface MissingCalendar {
  type: "missing_calendar";
  calendarId: string;
}

export type Warning =
  | MissingCalendar
  | ({ calendarId: string; calendarName: string } & (
      | { type: "unreadable_events"; count: number }
      | { type: "not_synced" }
    ));

export interface ListEventsRequest extends Window {
  calendarIds?: readonly string[] | undefined;
  calendarNames?: readonly string[] | undefined;
  includeCanceled?: boolean | undefined;
}

export interface ListEventsResult {
  events: BrokerEvent[];
  /** The oldest last sync among the queried calendars, as an ISO instant. */
  asOf: string | null;
  stale: boolean;
  warnings: Warning[];
}

export interface CalendarSummary {
  id: string;
  name: string;
  kind: CachedCalendar["kind"];
  color: string | null;
  lastSyncedAt: string | null;
  stale: boolean;
}

export interface ListCalendarsResult {
  calendars: CalendarSummary[];
  asOf: string | null;
  stale: boolean;
  warnings: MissingCalendar[];
}

/** A request that can't be answered. Messages echo nothing of it. */
export class QueryError extends Error {
  override name = "QueryError";
}

export interface QueryOptions {
  cache: Pick<Cache, "calendars" | "resources">;
  /** Where all-day and floating events are placed (D6). */
  referenceZone: string;
  mode: "auto" | "manual";
  /** True if a sync failed and the cache could not be told (D8). */
  syncFailureUnrecorded: () => boolean;
  maxWindowDays?: number;
  now?: () => number;
}

const DAY = 86_400_000;
const iso = (at: number) => new Date(at).toISOString();
/** In auto mode, a calendar synced longer ago than this is stale (D9). */
export const STALE_AFTER_MS = 30 * 60_000;
/** How long to work before letting the event loop have a turn. */
const SLICE_MS = 40;

/** What is remembered of a resource, for as long as its etag stands. */
interface Known {
  etag: string;
  /** Unset while something in it is unreadable: it is then always expanded. */
  extent?: Extent | undefined;
  /** What could not be read, so that it is not paid for again. */
  failures: Failures;
}

export type Query = ReturnType<typeof createQuery>;

export function createQuery({
  cache,
  referenceZone,
  mode,
  syncFailureUnrecorded,
  maxWindowDays = 366,
  now = Date.now,
}: QueryOptions) {
  /** By calendar, then href. */
  const known = new Map<string, Map<string, Known>>();

  /** Drops what is remembered of calendars and resources that are gone. */
  function forget(
    calendars: readonly CachedCalendar[],
    queried: readonly CachedCalendar[],
    resources: readonly CachedResource[],
  ): void {
    const ids = new Set(calendars.map((c) => c.id));
    for (const id of known.keys()) if (!ids.has(id)) known.delete(id);
    const hrefs = new Map(queried.map((c) => [c.id, new Set<string>()]));
    for (const r of resources) hrefs.get(r.calendarId)?.add(r.href);
    for (const [id, present] of hrefs) {
      const entries = known.get(id);
      for (const href of entries?.keys() ?? []) {
        if (!present.has(href)) entries?.delete(href);
      }
    }
  }

  /** The resource's occurrences in the window, and what could not be read. */
  function read(
    resource: CachedResource,
    window: Window,
  ): { occurrences: Occurrence[]; unreadable: number } {
    const { calendarId, href, etag, ics } = resource;
    let entries = known.get(calendarId);
    if (!entries) {
      entries = new Map();
      known.set(calendarId, entries);
    }
    const before = entries.get(href);
    const same = before?.etag === etag ? before : undefined;
    if (same?.extent && !mayOverlap(same.extent, window)) {
      return { occurrences: [], unreadable: 0 };
    }
    const failures: Failures = same?.failures ?? new Map();
    const found = expandIcs(ics, window, referenceZone, failures);
    let { extent } = found;
    // A counted series shows its end only to a window that reaches it.
    if (extent && same?.extent) {
      extent = { ...extent, end: Math.min(extent.end, same.extent.end) };
    }
    entries.set(href, { etag, extent, failures });
    return found;
  }

  function select(
    visible: readonly CachedCalendar[],
    { calendarIds, calendarNames }: ListEventsRequest,
  ): readonly CachedCalendar[] {
    if (!calendarIds && !calendarNames) return visible;
    const chosen = new Set<CachedCalendar>();
    const choose = (matches: (c: CachedCalendar) => boolean) => {
      const found = visible.filter(matches);
      // A hidden calendar gets the same answer as one that does not exist.
      if (!found.length) throw new QueryError("unknown calendar");
      for (const calendar of found) chosen.add(calendar);
    };
    for (const id of calendarIds ?? []) choose((c) => c.id === id);
    for (const name of calendarNames ?? []) choose((c) => c.name === name);
    return visible.filter((c) => chosen.has(c));
  }

  function isStale(c: CachedCalendar, at: number): boolean {
    if (c.lastError !== undefined) return true;
    if (c.kind === "calendar" && syncFailureUnrecorded()) return true;
    // Feeds are not fetched yet, so a new subscription is only warned about.
    if (c.lastSyncedAt === undefined) return c.kind !== "subscription";
    return mode === "auto" && at - c.lastSyncedAt > STALE_AFTER_MS;
  }

  /** The allowlist (D3). Everything that is read goes through here. */
  const visibleTo = (
    calendars: readonly CachedCalendar[],
    allowed: readonly string[] | undefined,
  ) => calendars.filter((c) => allowed?.includes(c.id) ?? true);

  /** What the allowlist names in vain: deleted, recreated, or mistyped. */
  function missingFrom(
    calendars: readonly CachedCalendar[],
    allowed: readonly string[] = [],
  ): MissingCalendar[] {
    const ids = new Set(allowed);
    for (const c of calendars) ids.delete(c.id);
    return [...ids].map((calendarId) => ({
      type: "missing_calendar",
      calendarId,
    }));
  }

  /** How current an answer from `queried` is. */
  function freshness(
    queried: readonly CachedCalendar[],
    visible: readonly CachedCalendar[],
    missing: readonly MissingCalendar[],
    at: number,
  ): { asOf: string | null; stale: boolean } {
    const synced = queried.flatMap((c) => c.lastSyncedAt ?? []);
    return {
      asOf: synced.length ? iso(Math.min(...synced)) : null,
      // With nothing to see, as before the first sync, an empty answer must
      // not read as a free schedule.
      stale:
        !visible.length ||
        missing.length > 0 ||
        queried.some((c) => isStale(c, at)),
    };
  }

  function listCalendars(
    allowedCalendars: readonly string[] | undefined,
  ): ListCalendarsResult {
    const calendars = cache.calendars();
    const visible = visibleTo(calendars, allowedCalendars);
    const missing = missingFrom(calendars, allowedCalendars);
    const at = now();
    return {
      calendars: visible.map((c) => ({
        id: c.id,
        name: c.name,
        kind: c.kind,
        color: c.color ?? null,
        lastSyncedAt: c.lastSyncedAt === undefined ? null : iso(c.lastSyncedAt),
        stale: isStale(c, at),
      })),
      ...freshness(visible, visible, missing, at),
      warnings: missing,
    };
  }

  async function listEvents(
    request: ListEventsRequest,
    allowedCalendars: readonly string[] | undefined,
  ): Promise<ListEventsResult> {
    const { start, end, includeCanceled = true } = request;
    const span = end.getTime() - start.getTime();
    // Also false for an invalid date, whose span is NaN.
    if (!(span > 0)) throw new QueryError("invalid time window");
    if (span > maxWindowDays * DAY) {
      throw new QueryError(`time window longer than ${maxWindowDays} days`);
    }

    // The load counts toward the first slice of work.
    let turn = performance.now();
    // Read together, without a turn between, so a sync cannot come in between.
    const calendars = cache.calendars();
    const visible = visibleTo(calendars, allowedCalendars);
    const selected = select(visible, request);
    const resources = cache.resources(selected.map((c) => c.id));
    // Now, not after the turns below, in which a sync can change the answer.
    const missing = missingFrom(calendars, allowedCalendars);
    const current = freshness(selected, visible, missing, now());
    forget(calendars, selected, resources);

    const names = new Map(selected.map((c) => [c.id, c.name]));
    const unreadable = new Map<string, number>();
    const found: { event: BrokerEvent; startMs: number }[] = [];
    for (const resource of resources) {
      if (performance.now() - turn >= SLICE_MS) {
        await nextTurn();
        turn = performance.now();
      }
      const { calendarId, href, etag } = resource;
      const calendarName = names.get(calendarId) as string;
      const result = read(resource, { start, end });
      if (result.unreadable) {
        const count = unreadable.get(calendarId) ?? 0;
        unreadable.set(calendarId, count + result.unreadable);
      }
      for (const { startMs, endMs, ...fields } of result.occurrences) {
        if (!includeCanceled && fields.status === "canceled") continue;
        const event = { calendarId, calendarName, ...fields, href, etag };
        found.push({ event, startMs });
      }
    }

    const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
    found.sort(
      (a, b) =>
        a.startMs - b.startMs ||
        order(a.event.calendarId, b.event.calendarId) ||
        order(a.event.uid, b.event.uid) ||
        order(a.event.recurrenceId ?? "", b.event.recurrenceId ?? ""),
    );

    const warnings = selected.flatMap((c): Warning[] => {
      const calendar = { calendarId: c.id, calendarName: c.name };
      const count = unreadable.get(c.id);
      return [
        ...(c.lastSyncedAt === undefined
          ? [{ ...calendar, type: "not_synced" as const }]
          : []),
        ...(count
          ? [{ ...calendar, type: "unreadable_events" as const, count }]
          : []),
      ];
    });

    return {
      events: found.map((f) => f.event),
      ...current,
      warnings: [...warnings, ...missing],
    };
  }

  return { listCalendars, listEvents };
}
