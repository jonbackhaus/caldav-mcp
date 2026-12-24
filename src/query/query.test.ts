import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Cache, type CalendarListing, openCache } from "../cache/cache.js";
import { expandIcs } from "../recurrence/expand.js";
import { createQuery, type ListEventsRequest, QueryError } from "./query.js";

// The real expansion, watched.
vi.mock("../recurrence/expand.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../recurrence/expand.js")>();
  return { ...real, expandIcs: vi.fn(real.expandIcs) };
});

const NOW = Date.parse("2026-10-15T12:00:00Z");
const MINUTE = 60_000;

let dir: string;
let cache: Cache;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "query-test-"));
  cache = openCache(join(dir, "cache.db"));
  vi.mocked(expandIcs).mockClear();
});

afterEach(() => {
  cache.close();
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const calendar = (...lines: string[]) =>
  ["BEGIN:VCALENDAR", "VERSION:2.0", ...lines, "END:VCALENDAR"].join("\r\n");
const vevent = (uid: string, ...lines: string[]) => [
  "BEGIN:VEVENT",
  `UID:${uid}`,
  ...lines,
  "END:VEVENT",
];
const event = (uid: string, ...lines: string[]) =>
  calendar(...vevent(uid, ...lines));
const at = (uid: string, start: string, ...lines: string[]) =>
  event(uid, `DTSTART:${start}`, ...lines);

const listing = (
  id: string,
  name = `Synthetic ${id}`,
  kind: CalendarListing["kind"] = "calendar",
): CalendarListing => ({ id, kind, name, color: undefined });

/** Stores resources, by href, and marks the calendar synced. */
function store(
  id: string,
  resources: Record<string, string>,
  { etag = "1", syncedAt = NOW as number | undefined, full = true } = {},
): void {
  cache.applySync(id, {
    upserts: Object.entries(resources).map(([href, ics]) => ({
      href,
      etag,
      ics,
    })),
    deletes: [],
    syncToken: undefined,
    ctag: undefined,
    syncedAt,
    full,
  });
}

function calendars(...listings: CalendarListing[]): void {
  cache.syncCalendars(listings);
}

const query = (options: Partial<Parameters<typeof createQuery>[0]> = {}) =>
  createQuery({
    cache,
    referenceZone: "America/New_York",
    mode: "auto",
    now: () => NOW,
    syncFailureUnrecorded: () => false,
    ...options,
  });

const range = (start: string, end: string) => ({
  start: new Date(start),
  end: new Date(end),
});
const OCTOBER = range("2026-10-01T00:00:00Z", "2026-11-01T00:00:00Z");

const list = (
  request: Partial<ListEventsRequest> = {},
  allowed?: readonly string[],
) => query().listEvents({ ...OCTOBER, ...request }, allowed);
const uids = async (
  request: Partial<ListEventsRequest> = {},
  allowed?: readonly string[],
) => (await list(request, allowed)).events.map((e) => e.uid);

describe("events", () => {
  it("returns BrokerEvents with calendar, href and etag", async () => {
    calendars(listing("/a/"));
    store(
      "/a/",
      {
        "/a/1.ics": at("one", "20261007T120000Z", "SUMMARY:Synthetic"),
      },
      { etag: '"e1"' },
    );
    expect((await list()).events).toEqual([
      {
        calendarId: "/a/",
        calendarName: "Synthetic /a/",
        uid: "one",
        recurrenceId: null,
        allDay: false,
        start: "2026-10-07T12:00:00+00:00",
        end: "2026-10-07T12:00:00+00:00",
        timeZone: "UTC",
        title: "Synthetic",
        status: "confirmed",
        location: null,
        description: null,
        url: null,
        href: "/a/1.ics",
        etag: '"e1"',
      },
    ]);
  });

  it("returns what overlaps [start, end)", async () => {
    calendars(listing("/a/"));
    store("/a/", {
      "before.ics": at("before", "20260930T230000Z", "DURATION:PT1H"),
      "running.ics": at("running", "20260930T230000Z", "DURATION:PT2H"),
      "at-end.ics": at("at-end", "20261101T000000Z"),
      "last.ics": at("last", "20261031T235959Z"),
      "all-day.ics": event("all-day", "DTSTART;VALUE=DATE:20260930"),
    });
    // September 30 in New York ends at 04:00Z on October 1.
    expect(await uids()).toEqual(["all-day", "running", "last"]);
  });

  it("sorts by start instant, calendar, uid and recurrenceId", async () => {
    calendars(listing("/b/"), listing("/a/"));
    store("/b/", { "1.ics": at("a-uid", "20261007T120000Z") });
    store("/a/", {
      "1.ics": at("z-uid", "20261007T120000Z"),
      "2.ics": at("m-uid", "20261007T120000Z"),
      // 11:00Z, though its text reads later than the others.
      "3.ics": event("early", "DTSTART;TZID=Asia/Tokyo:20261007T200000"),
      // Two instances moved onto one time.
      "4.ics": calendar(
        ...vevent(
          "tie",
          "DTSTART:20261001T120000Z",
          "RRULE:FREQ=DAILY;COUNT=3",
        ),
        ...vevent(
          "tie",
          "RECURRENCE-ID:20261003T120000Z",
          "DTSTART:20261009T120000Z",
        ),
        ...vevent(
          "tie",
          "RECURRENCE-ID:20261002T120000Z",
          "DTSTART:20261009T120000Z",
        ),
      ),
    });
    const { events } = await list();
    expect(events.map((e) => [e.calendarId, e.uid, e.recurrenceId])).toEqual([
      ["/a/", "tie", "2026-10-01T12:00:00.000Z"],
      ["/a/", "early", null],
      ["/a/", "m-uid", null],
      ["/a/", "z-uid", null],
      ["/b/", "a-uid", null],
      ["/a/", "tie", "2026-10-02T12:00:00.000Z"],
      ["/a/", "tie", "2026-10-03T12:00:00.000Z"],
    ]);
  });

  it("includes canceled events unless told not to", async () => {
    calendars(listing("/a/"));
    store("/a/", {
      "1.ics": at("off", "20261007T120000Z", "STATUS:CANCELLED"),
      "2.ics": at("on", "20261008T120000Z"),
    });
    expect(await uids()).toEqual(["off", "on"]);
    expect(await uids({ includeCanceled: true })).toEqual(["off", "on"]);
    expect(await uids({ includeCanceled: false })).toEqual(["on"]);
  });
});

describe("window", () => {
  it.each([
    ["an invalid start", range("nonsense", "2026-11-01T00:00:00Z")],
    ["an invalid end", range("2026-10-01T00:00:00Z", "nonsense")],
    ["a reversed one", range("2026-11-01T00:00:00Z", "2026-10-01T00:00:00Z")],
    ["an empty one", range("2026-10-01T00:00:00Z", "2026-10-01T00:00:00Z")],
    ["367 days", range("2026-01-01T00:00:00Z", "2027-01-03T00:00:00Z")],
  ])("rejects %s", async (_, window) => {
    await expect(list(window)).rejects.toThrow(QueryError);
  });

  it("accepts 366 days, or the configured maximum", async () => {
    const year = range("2028-01-01T00:00:00Z", "2029-01-01T00:00:00Z");
    await expect(list(year)).resolves.toMatchObject({ events: [] });
    const week = query({ maxWindowDays: 7 });
    await expect(week.listEvents(OCTOBER, undefined)).rejects.toThrow(
      QueryError,
    );
  });
});

describe("calendars", () => {
  beforeEach(() => {
    calendars(
      listing("/a/", "Home"),
      listing("/b/", "Work"),
      listing("/c/", "Work"),
      listing("/d/", "Secret"),
    );
    for (const id of ["a", "b", "c", "d"]) {
      store(`/${id}/`, { "1.ics": at(id, "20261007T120000Z") });
    }
  });

  it("takes the union of ids and names, every calendar of a name", async () => {
    expect(await uids()).toEqual(["a", "b", "c", "d"]);
    expect(await uids({ calendarIds: ["/a/"] })).toEqual(["a"]);
    expect(await uids({ calendarNames: ["Work"] })).toEqual(["b", "c"]);
    expect(
      await uids({ calendarIds: ["/b/", "/a/"], calendarNames: ["Work"] }),
    ).toEqual(["a", "b", "c"]);
  });

  it("selects nothing for empty lists", async () => {
    expect(await uids({ calendarIds: [] })).toEqual([]);
    expect(await uids({ calendarNames: [] })).toEqual([]);
    expect(await uids({ calendarIds: [], calendarNames: ["Home"] })).toEqual([
      "a",
    ]);
  });

  it("applies the allowlist", async () => {
    expect(await uids({}, ["/a/", "/b/"])).toEqual(["a", "b"]);
    expect(await uids({ calendarNames: ["Work"] }, ["/b/"])).toEqual(["b"]);
    expect(await list({}, [])).toEqual({
      events: [],
      asOf: null,
      stale: true,
      warnings: [],
    });
  });

  it.each([
    { calendarIds: ["/d/"] },
    { calendarIds: ["/nowhere/"] },
    { calendarNames: ["Secret"] },
    { calendarNames: ["Nowhere"] },
    { calendarIds: ["/a/"], calendarNames: ["Secret"] },
  ])("treats hidden and unknown alike: %j", async (request) => {
    const error = await list(request, ["/a/"]).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(QueryError);
    expect((error as QueryError).message).toBe("unknown calendar");
  });
});

describe("freshness", () => {
  const freshness = async (mode: "auto" | "manual" = "auto") => {
    const found = await query({ mode }).listEvents(OCTOBER, undefined);
    return { asOf: found.asOf, stale: found.stale };
  };

  it("is as of the oldest sync among the queried calendars", async () => {
    calendars(listing("/a/"), listing("/b/"));
    store("/a/", {}, { syncedAt: NOW - MINUTE });
    store("/b/", {}, { syncedAt: NOW - 2 * MINUTE });
    expect(await freshness()).toEqual({
      asOf: "2026-10-15T11:58:00.000Z",
      stale: false,
    });
    expect((await list({ calendarIds: ["/a/"] })).asOf).toBe(
      "2026-10-15T11:59:00.000Z",
    );
  });

  it("is stale after 30 minutes, in auto mode only", async () => {
    calendars(listing("/a/"));
    store("/a/", {}, { syncedAt: NOW - 30 * MINUTE });
    expect((await freshness()).stale).toBe(false);
    store("/a/", {}, { syncedAt: NOW - 30 * MINUTE - 1 });
    expect((await freshness()).stale).toBe(true);
    expect((await freshness("manual")).stale).toBe(false);
  });

  it("is stale after an error, in both modes", async () => {
    calendars(listing("/a/"));
    store("/a/", {});
    cache.recordError("/a/", "synthetic failure");
    expect((await freshness()).stale).toBe(true);
    expect((await freshness("manual")).stale).toBe(true);
  });

  it("is stale after a failure the cache doesn't show, in both modes", async () => {
    calendars(listing("/a/"), listing("/s/", "Feed", "subscription"));
    store("/a/", {});
    for (const mode of ["auto", "manual"] as const) {
      const failed = query({ mode, syncFailureUnrecorded: () => true });
      expect((await failed.listEvents(OCTOBER, undefined)).stale).toBe(true);
      expect(failed.listCalendars(undefined)).toMatchObject({
        stale: true,
        calendars: [
          { id: "/a/", stale: true },
          { id: "/s/", stale: false },
        ],
      });
    }
  });

  it("goes by the failure known when the cache was read", async () => {
    calendars(listing("/a/"));
    store("/a/", { "/a/1.ics": at("one", "20261007T120000Z") });
    let failed = true;
    vi.mocked(expandIcs).mockImplementationOnce(() => {
      failed = false; // a sync succeeds during the query
      return { occurrences: [], unreadable: 0 };
    });
    const found = await query({
      syncFailureUnrecorded: () => failed,
    }).listEvents(OCTOBER, undefined);
    expect(failed).toBe(false);
    expect(found.stale).toBe(true);
  });

  it("warns of a never-synced calendar, and is stale", async () => {
    calendars(listing("/a/", "Home"), listing("/b/", "New"));
    store("/a/", {});
    expect(await list()).toEqual({
      events: [],
      asOf: "2026-10-15T12:00:00.000Z",
      stale: true,
      warnings: [
        { calendarId: "/b/", calendarName: "New", type: "not_synced" },
      ],
    });
    expect((await freshness("manual")).stale).toBe(true);
  });

  it("only warns of a never-synced subscription, until it fails", async () => {
    calendars(listing("/s/", "Feed", "subscription"));
    expect(await list()).toEqual({
      events: [],
      asOf: null,
      stale: false,
      warnings: [
        { calendarId: "/s/", calendarName: "Feed", type: "not_synced" },
      ],
    });
    cache.recordError("/s/", "synthetic failure");
    expect((await freshness()).stale).toBe(true);
  });
});

describe("no visible calendar", () => {
  it.each(["auto", "manual"] as const)(
    "is stale, never an empty schedule, in %s mode",
    async (mode) => {
      const core = query({ mode });
      const nothing = { asOf: null, stale: true };
      expect(await core.listEvents(OCTOBER, undefined)).toEqual({
        ...nothing,
        events: [],
        warnings: [],
      });
      expect(core.listCalendars(undefined)).toEqual({
        ...nothing,
        calendars: [],
        warnings: [],
      });
    },
  );

  it("is so when the allowlist hides all of them", async () => {
    calendars(listing("/a/"));
    store("/a/", {});
    expect(query().listCalendars(["/nowhere/"])).toEqual({
      calendars: [],
      asOf: null,
      stale: true,
      warnings: [{ type: "missing_calendar", calendarId: "/nowhere/" }],
    });
  });
});

describe("an allowlisted calendar that is missing", () => {
  const missing = { type: "missing_calendar", calendarId: "/gone/" };

  beforeEach(() => {
    calendars(listing("/a/"), listing("/b/"), listing("/x/", "Hidden"));
    store("/a/", { "/a/1.ics": at("one", "20261007T120000Z") });
    store("/b/", { "/b/1.ics": at("bad", "garbage") });
    store("/x/", {});
  });

  it("is warned of, once, and makes the answer stale", async () => {
    const allowed = ["/gone/", "/a/", "/gone/"];
    const found = await list({}, allowed);
    expect(found.events.map((e) => e.uid)).toEqual(["one"]);
    expect(found).toMatchObject({ stale: true, warnings: [missing] });
    expect(query().listCalendars(allowed)).toMatchObject({
      // The calendar that is there is current.
      calendars: [{ id: "/a/", stale: false }],
      stale: true,
      warnings: [missing],
    });
  });

  it("is warned of whatever calendars are asked for", async () => {
    const found = await list({ calendarIds: ["/a/"] }, ["/a/", "/gone/"]);
    expect(found).toMatchObject({ stale: true, warnings: [missing] });
  });

  it("is as unknown as any other when asked for", async () => {
    await expect(
      list({ calendarIds: ["/gone/"] }, ["/a/", "/gone/"]),
    ).rejects.toThrow(new QueryError("unknown calendar"));
  });

  it("comes after the warnings about calendars that are there", async () => {
    const { warnings } = await list({}, ["/gone/", "/b/"]);
    expect(warnings).toEqual([
      {
        type: "unreadable_events",
        calendarId: "/b/",
        calendarName: "Synthetic /b/",
        count: 1,
      },
      missing,
    ]);
  });

  it.each([
    ["every calendar exists", ["/a/", "/b/"]],
    ["there is no allowlist", undefined],
  ])("is not warned of if %s", async (_, allowed) => {
    const found = await list({ calendarIds: ["/a/"] }, allowed);
    expect(found).toMatchObject({ stale: false, warnings: [] });
    expect(query().listCalendars(allowed).warnings).toEqual([]);
  });
});

describe("listCalendars", () => {
  it("returns the visible calendars with their freshness", () => {
    calendars(
      { ...listing("/a/", "Home"), color: "#112233" },
      listing("/b/", "New"),
      listing("/s/", "Feed", "subscription"),
      listing("/x/", "Hidden"),
    );
    store("/a/", {}, { syncedAt: NOW - MINUTE });
    expect(query().listCalendars(["/a/", "/b/", "/s/"])).toEqual({
      calendars: [
        {
          id: "/a/",
          name: "Home",
          kind: "calendar",
          color: "#112233",
          lastSyncedAt: "2026-10-15T11:59:00.000Z",
          stale: false,
        },
        {
          id: "/b/",
          name: "New",
          kind: "calendar",
          color: null,
          lastSyncedAt: null,
          stale: true,
        },
        {
          id: "/s/",
          name: "Feed",
          kind: "subscription",
          color: null,
          lastSyncedAt: null,
          stale: false,
        },
      ],
      asOf: "2026-10-15T11:59:00.000Z",
      stale: true,
      warnings: [],
    });
    expect(query().listCalendars(["/a/"]).stale).toBe(false);
  });
});

describe("unreadable events", () => {
  const bad = (uid: string) => at(uid, "garbage", "SUMMARY:Synthetic-secret");

  it("returns the rest, and counts them per calendar", async () => {
    calendars(listing("/a/", "Home"), listing("/b/", "Feed"), listing("/c/"));
    store("/a/", { "1.ics": bad("x"), "2.ics": "not a calendar" });
    store("/b/", {
      "1.ics": calendar(
        ...vevent("y", "DTSTART:garbage"),
        ...vevent("ok", "DTSTART:20261007T120000Z"),
      ),
    });
    store("/c/", { "1.ics": bad("z") });
    const found = await list({}, ["/a/", "/b/"]);
    expect(found.events.map((e) => e.uid)).toEqual(["ok"]);
    expect(found.warnings).toEqual([
      {
        calendarId: "/a/",
        calendarName: "Home",
        type: "unreadable_events",
        count: 2,
      },
      {
        calendarId: "/b/",
        calendarName: "Feed",
        type: "unreadable_events",
        count: 1,
      },
    ]);
    expect(JSON.stringify(found)).not.toContain("Synthetic-secret");
  });

  it("keeps counting them on later queries", async () => {
    calendars(listing("/a/"));
    store("/a/", { "1.ics": bad("x") });
    const { listEvents } = query();
    const first = await listEvents(OCTOBER, undefined);
    expect(await listEvents(OCTOBER, undefined)).toEqual(first);
    expect(first.warnings).toHaveLength(1);
  });

  it("does not pay the time limit twice for one text", {
    timeout: 20_000,
  }, async () => {
    calendars(listing("/a/"));
    store("/a/", {
      "1.ics": event("hangs", "DTSTART;TZID=Europe/Paris:20261007T120000"),
    });
    const spy = vi
      .spyOn(Intl.DateTimeFormat.prototype, "formatToParts")
      .mockImplementation(() => {
        for (;;);
      });
    const { listEvents } = query();
    const first = await listEvents(OCTOBER, undefined);
    const began = performance.now();
    expect(await listEvents(OCTOBER, undefined)).toEqual(first);
    expect(performance.now() - began).toBeLessThan(1000);
    expect(first.warnings).toMatchObject([{ count: 1 }]);
    spy.mockRestore();
  });
});

describe("skipping what cannot reach the window", () => {
  const NOVEMBER = range("2026-11-01T00:00:00Z", "2026-12-01T00:00:00Z");
  const expanded = () => {
    const count = vi.mocked(expandIcs).mock.calls.length;
    vi.mocked(expandIcs).mockClear();
    return count;
  };

  beforeEach(() => {
    calendars(listing("/a/"));
    store("/a/", {
      "past.ics": at("past", "20200101T120000Z"),
      "now.ics": at("now", "20261007T120000Z"),
      "series.ics": at("series", "20200101T120000Z", "RRULE:FREQ=MONTHLY"),
    });
  });

  it("expands a resource again only if it can reach the window", async () => {
    const { listEvents } = query();
    await listEvents(OCTOBER, undefined);
    expect(expanded()).toBe(3);
    await listEvents(OCTOBER, undefined);
    expect(expanded()).toBe(2);
    await listEvents(NOVEMBER, undefined);
    expect(expanded()).toBe(1);
    const past = range("2019-12-31T00:00:00Z", "2020-01-02T00:00:00Z");
    const found = await listEvents(past, undefined);
    expect(found.events.map((e) => e.uid)).toEqual(["past", "series"]);
  });

  it("expands a resource again when its etag changes", async () => {
    const { listEvents } = query();
    await listEvents(OCTOBER, undefined);
    store(
      "/a/",
      { "past.ics": at("moved", "20261008T120000Z") },
      { etag: "2", full: false },
    );
    const found = await listEvents(OCTOBER, undefined);
    expect(found.events.map((e) => e.uid)).toContain("moved");
  });

  it.each([
    ["its resource", () => store("/a/", {})],
    ["its calendar", () => calendars()],
  ])("forgets what it knew once %s is gone", async (_, remove) => {
    const { listEvents } = query();
    await listEvents(OCTOBER, undefined);
    remove();
    await listEvents(OCTOBER, undefined);
    calendars(listing("/a/"));
    // Same href and etag, other content: only a forgotten entry sees it.
    store("/a/", { "past.ics": at("back", "20261008T120000Z") });
    const found = await listEvents(OCTOBER, undefined);
    expect(found.events.map((e) => e.uid)).toEqual(["back"]);
  });
});

describe("the event loop", () => {
  it("gets a turn during a long query", async () => {
    calendars(listing("/a/"));
    store(
      "/a/",
      Object.fromEntries(
        Array.from({ length: 10 }, (_, i) => [
          `${i}.ics`,
          at(`${i}`, "20261007T120000Z"),
        ]),
      ),
    );
    // As if every resource took 20 ms.
    let clock = 0;
    vi.spyOn(performance, "now").mockImplementation(() => {
      clock += 20;
      return clock;
    });
    let turns = 0;
    let running = true;
    const tick = () => {
      turns++;
      if (running) setImmediate(tick);
    };
    setImmediate(tick);
    const found = await list();
    running = false;
    expect(found.events).toHaveLength(10);
    expect(turns).toBeGreaterThanOrEqual(3);
  });
});
