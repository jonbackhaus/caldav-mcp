/**
 * The list_events core (ADR-0001 D3 allowlist, D5): reads the cache, expands,
 * filters and sorts. It knows nothing about MCP or syncing.
 */
import { setImmediate as nextTurn } from "node:timers/promises";
import type { Cache, CachedCalendar, CachedResource } from "../cache/cache.js";
import {
  type Extent,
  expandIcs,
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

export type Warning = { calendarId: string; calendarName: string } & (
  | { type: "unreadable_events"; count: number }
  | { type: "not_synced" }
);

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

/** A request that can't be answered. Messages echo nothing of it. */
export class QueryError extends Error {
  override name = "QueryError";
}

export interface QueryOptions {
  cache: Pick<Cache, "calendars" | "resources">;
  /** Where all-day and floating events are placed (D6). */
  referenceZone: string;
  mode: "auto" | "manual";
  maxWindowDays?: number;
  now?: () => number;
}

const DAY = 86_400_000;
/** In auto mode, a calendar synced longer ago than this is stale (D9). */
const STALE_AFTER_MS = 30 * 60_000;
/** How long to work before letting the event loop have a turn. */
const SLICE_MS = 40;

/** What is remembered of a resource, for as long as its etag stands. */
interface Known {
  etag: string;
  /** Unset while something in it is unreadable: it is then always expanded. */
  extent?: Extent | undefined;
  /** Events that ran out the time limit, and are not tried again. */
  skip: Set<string>;
}

export function createQuery({
  cache,
  referenceZone,
  mode,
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
    const skip = same?.skip ?? new Set<string>();
    const found = expandIcs(ics, window, referenceZone, skip);
    if (found.slow !== undefined) skip.add(found.slow);
    let { extent } = found;
    // A counted series shows its end only to a window that reaches it.
    if (extent && same?.extent) {
      extent = {
        start: extent.start,
        end: Math.min(extent.end, same.extent.end),
      };
    }
    entries.set(href, { etag, extent, skip });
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
    // Feeds are not fetched yet, so a new subscription is only warned about.
    if (c.lastSyncedAt === undefined) return c.kind !== "subscription";
    return mode === "auto" && at - c.lastSyncedAt > STALE_AFTER_MS;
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
    const selected = select(
      calendars.filter((c) => allowedCalendars?.includes(c.id) ?? true),
      request,
    );
    const resources = cache.resources(selected.map((c) => c.id));
    const at = now();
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

    const synced = selected.flatMap((c) => c.lastSyncedAt ?? []);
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
      asOf: synced.length
        ? new Date(synced.reduce((a, b) => Math.min(a, b))).toISOString()
        : null,
      stale: selected.some((c) => isStale(c, at)),
      warnings,
    };
  }

  return { listEvents };
}
