import { readFileSync } from "node:fs";
import ICAL from "ical.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ExpandError, expandIcs, type Failures, mayOverlap } from "./expand.js";

// A test that fails must not leave its hang behind for the next one.
afterEach(() => {
  vi.restoreAllMocks();
});

const NEW_YORK = "America/New_York";
const fixture = (name: string) =>
  readFileSync(new URL(`./fixtures/${name}.ics`, import.meta.url), "utf8");
const range = (start: string, end: string) => ({
  start: new Date(start),
  end: new Date(end),
});
const AUTUMN = range("2026-10-01T00:00:00Z", "2026-12-01T00:00:00Z");
/** The occurrences of a text in which everything is expected to be readable. */
const expand = (ics: string, window = AUTUMN, zone = NEW_YORK) => {
  const { occurrences, unreadable } = expandIcs(ics, window, zone);
  if (unreadable) throw new ExpandError(`unreadable: ${unreadable}`);
  return occurrences.sort((a, b) => a.startMs - b.startMs);
};
const starts = (name: string, window = AUTUMN) =>
  expand(fixture(name), window).map((o) => o.start);

const calendar = (...lines: string[]) =>
  ["BEGIN:VCALENDAR", "VERSION:2.0", ...lines, "END:VCALENDAR"].join("\r\n");
const vevent = (...lines: string[]) => [
  "BEGIN:VEVENT",
  "UID:test@example.com",
  ...lines,
  "END:VEVENT",
];
const event = (...lines: string[]) => calendar(...vevent(...lines));
/** A VEVENT with a UID of its own, or with none. */
const one = (uid: string | undefined, ...lines: string[]) => [
  "BEGIN:VEVENT",
  ...(uid === undefined ? [] : [`UID:${uid}`]),
  ...lines,
  "END:VEVENT",
];
const zone = (tzid: string, offset: string) => [
  "BEGIN:VTIMEZONE",
  `TZID:${tzid}`,
  "BEGIN:STANDARD",
  "DTSTART:19700101T000000",
  `TZOFFSETFROM:${offset}`,
  `TZOFFSETTO:${offset}`,
  "END:STANDARD",
  "END:VTIMEZONE",
];

describe("fields", () => {
  it("fills every field, with offsets in the event's own zone", () => {
    const ics = event(
      "DTSTART;TZID=America/Chicago:20261119T180000",
      "DTEND;TZID=America/Chicago:20261119T190000",
      "SUMMARY:Synthetic dinner",
      "STATUS:TENTATIVE",
      "LOCATION:Synthetic hall",
      "DESCRIPTION:Line one\\nLine two",
      "URL:https://example.com/x",
    );
    expect(expand(ics)).toEqual([
      {
        uid: "test@example.com",
        recurrenceId: null,
        allDay: false,
        start: "2026-11-19T18:00:00-06:00",
        end: "2026-11-19T19:00:00-06:00",
        startMs: Date.parse("2026-11-20T00:00:00Z"),
        endMs: Date.parse("2026-11-20T01:00:00Z"),
        timeZone: "America/Chicago",
        title: "Synthetic dinner",
        status: "tentative",
        location: "Synthetic hall",
        description: "Line one\nLine two",
        url: "https://example.com/x",
      },
    ]);
  });

  it("defaults the optional fields", () => {
    expect(expand(event("DTSTART:20261119T180000Z"))[0]).toMatchObject({
      start: "2026-11-19T18:00:00+00:00",
      end: "2026-11-19T18:00:00+00:00",
      timeZone: "UTC",
      title: "",
      status: "confirmed",
      location: null,
      description: null,
      url: null,
    });
  });
});

describe("recurrence", () => {
  it("leaves out an EXDATE and keeps local time across the DST change", () => {
    expect(starts("weekly-exdate")).toEqual([
      "2026-10-19T18:00:00-04:00",
      "2026-11-02T18:00:00-05:00",
      "2026-11-09T18:00:00-05:00",
    ]);
  });

  it("reports a moved instance at its new time, once", () => {
    const list = expand(fixture("moved"));
    expect(list.map((o) => o.start)).toEqual([
      "2026-10-19T18:00:00-04:00",
      "2026-10-28T17:00:00-04:00",
      "2026-11-02T18:00:00-05:00",
    ]);
    expect(list[1]?.recurrenceId).toBe("2026-10-26T22:00:00.000Z");
    expect(list[0]?.recurrenceId).toBe("2026-10-19T22:00:00.000Z");
  });

  it("uses the new time to decide whether a moved instance is in the window", () => {
    const oldDay = range("2026-10-26T04:00:00Z", "2026-10-27T04:00:00Z");
    const newDay = range("2026-10-28T04:00:00Z", "2026-10-29T04:00:00Z");
    expect(starts("moved", oldDay)).toEqual([]);
    expect(starts("moved", newDay)).toEqual(["2026-10-28T17:00:00-04:00"]);
  });

  it("keeps a canceled instance and marks it", () => {
    expect(expand(fixture("canceled")).map((o) => o.status)).toEqual([
      "confirmed",
      "canceled",
      "confirmed",
    ]);
  });

  it("handles several weekdays and UNTIL", () => {
    expect(starts("two-days-until")).toEqual([
      "2026-10-20T18:30:00-04:00",
      "2026-10-23T18:30:00-04:00",
      "2026-10-27T18:30:00-04:00",
      "2026-10-30T18:30:00-04:00",
    ]);
  });

  it("adds RDATEs, including a period with its own length", () => {
    const list = expand(fixture("rdate"));
    expect(list.map((o) => [o.start, o.end])).toEqual([
      ["2026-10-20T10:00:00-04:00", "2026-10-20T11:00:00-04:00"],
      ["2026-10-22T10:00:00-04:00", "2026-10-22T11:00:00-04:00"],
      ["2026-11-05T10:00:00-05:00", "2026-11-05T11:00:00-05:00"],
      ["2026-11-10T10:00:00-05:00", "2026-11-10T12:00:00-05:00"],
    ]);
  });

  it("includes an event already in progress and excludes one at an edge", () => {
    const hit = (start: string, end: string) =>
      starts("weekly-exdate", range(start, end)).length;
    expect(hit("2026-10-19T22:30:00Z", "2026-10-19T22:45:00Z")).toBe(1);
    expect(hit("2026-10-19T23:00:00Z", "2026-10-20T00:00:00Z")).toBe(0);
    expect(hit("2026-10-19T21:00:00Z", "2026-10-19T22:00:00Z")).toBe(0);
  });

  it("includes an instant event on the window's first moment", () => {
    const ics = event("DTSTART:20261119T180000Z");
    const window = range("2026-11-19T18:00:00Z", "2026-11-20T00:00:00Z");
    expect(expand(ics, window)).toHaveLength(1);
  });

  it("applies a THISANDFUTURE override to later instances", () => {
    const list = expand(fixture("thisandfuture"));
    expect(list.map((o) => [o.start, o.end, o.title])).toEqual([
      [
        "2026-10-19T18:00:00-04:00",
        "2026-10-19T19:00:00-04:00",
        "Synthetic weekly",
      ],
      [
        "2026-10-27T09:00:00-04:00",
        "2026-10-27T10:30:00-04:00",
        "Synthetic new time",
      ],
      [
        "2026-11-03T09:00:00-05:00",
        "2026-11-03T10:30:00-05:00",
        "Synthetic new time",
      ],
      [
        "2026-11-11T12:00:00-05:00",
        "2026-11-11T13:00:00-05:00",
        "Synthetic one-off",
      ],
      [
        "2026-11-17T09:00:00-05:00",
        "2026-11-17T10:30:00-05:00",
        "Synthetic new time",
      ],
    ]);
    expect(list[2]?.recurrenceId).toBe("2026-11-02T23:00:00.000Z");
  });

  it("finds an instance that THISANDFUTURE shifted into the window", () => {
    const ics = calendar(
      ...vevent("DTSTART:20261001T120000Z", "RRULE:FREQ=DAILY"),
      ...vevent(
        "RECURRENCE-ID;RANGE=THISANDFUTURE:20261002T120000Z",
        "DTSTART:20260922T120000Z",
      ),
    );
    const day = range("2026-10-20T00:00:00Z", "2026-10-21T00:00:00Z");
    expect(expand(ics, day)).toMatchObject([
      { recurrenceId: "2026-10-30T12:00:00.000Z" },
    ]);
  });

  it("handles a series split by UNTIL and continued under a new UID", () => {
    expect(
      expand(fixture("split-series")).map((o) => [o.uid, o.start]),
    ).toEqual([
      ["split-old@example.com", "2026-10-19T18:00:00-04:00"],
      ["split-old@example.com", "2026-10-26T18:00:00-04:00"],
      ["split-new@example.com", "2026-11-02T08:00:00-05:00"],
      ["split-new@example.com", "2026-11-09T08:00:00-05:00"],
    ]);
  });

  it("matches overrides within their own UID and keeps orphans", () => {
    expect(
      expand(fixture("feed")).map((o) => [o.title, o.start, o.recurrenceId]),
    ).toEqual([
      ["Synthetic A", "2026-10-05", "2026-10-05"],
      ["Synthetic B", "2026-10-12", null],
      [
        "Synthetic orphan",
        "2026-10-13T12:00:00+00:00",
        "2026-10-12T12:00:00.000Z",
      ],
      ["Synthetic A moved", "2026-10-14", "2026-10-12"],
    ]);
  });

  it("expands an all-day series with UNTIL and EXDATE", () => {
    const ics = event(
      "DTSTART;VALUE=DATE:20261030",
      "RRULE:FREQ=DAILY;UNTIL=20261102",
      "EXDATE;VALUE=DATE:20261031",
    );
    expect(expand(ics).map((o) => [o.start, o.end])).toEqual([
      ["2026-10-30", "2026-10-31"],
      ["2026-11-01", "2026-11-02"],
      ["2026-11-02", "2026-11-03"],
    ]);
  });

  it.each([
    ["a master without a rule", [], ":20261007T120000Z"],
    [
      "a date for a timed series",
      ["RRULE:FREQ=DAILY;COUNT=1"],
      ";VALUE=DATE:20261007",
    ],
  ])("does not report an overridden instance twice: %s", (_, rule, id) => {
    const ics = calendar(
      ...vevent("DTSTART:20261007T120000Z", ...rule),
      ...vevent(`RECURRENCE-ID${id}`, "DTSTART:20261007T150000Z"),
    );
    expect(expand(ics).map((o) => o.start)).toEqual([
      "2026-10-07T15:00:00+00:00",
    ]);
  });

  it("finds the instances of a long-running daily series", () => {
    const ics = event(
      "DTSTART;TZID=America/New_York:19900101T090000",
      "RRULE:FREQ=DAILY",
    );
    const day = range("2026-10-20T00:00:00Z", "2026-10-21T00:00:00Z");
    expect(expand(ics, day).map((o) => o.start)).toEqual([
      "2026-10-20T09:00:00-04:00",
    ]);
  });
});

describe("DST", () => {
  const YEAR = range("2026-01-01T00:00:00Z", "2027-01-01T00:00:00Z");
  const local = [
    // 02:30 does not exist on March 8: RFC 5545 uses the offset before the gap.
    "2026-03-07T02:30:00-05:00",
    "2026-03-08T03:30:00-04:00",
    "2026-03-09T02:30:00-04:00",
    // 01:30 happens twice on November 1: the first one counts.
    "2026-10-31T01:30:00-04:00",
    "2026-11-01T01:30:00-04:00",
    "2026-11-02T01:30:00-05:00",
  ];

  it("resolves skipped and repeated local times by VTIMEZONE", () => {
    expect(starts("dst", YEAR)).toEqual(local);
  });

  it("resolves them the same way by name", () => {
    const ics = fixture("dst").replace(
      /BEGIN:VTIMEZONE[\s\S]*END:VTIMEZONE\n/,
      "",
    );
    expect(expand(ics, YEAR).map((o) => o.start)).toEqual(local);
  });
});

describe("all-day and floating", () => {
  it("gives all-day events as dates with an exclusive end", () => {
    expect(expand(fixture("all-day-multi"))).toMatchObject([
      {
        allDay: true,
        start: "2026-10-30",
        end: "2026-11-02",
        timeZone: null,
        startMs: Date.parse("2026-10-30T04:00:00Z"),
        endMs: Date.parse("2026-11-02T05:00:00Z"),
      },
    ]);
  });

  it("places all-day events in the reference zone at both window edges", () => {
    const hit = (start: string, end: string) =>
      starts("all-day-multi", range(start, end)).length;
    expect(hit("2026-10-29T04:00:00Z", "2026-10-30T04:00:00Z")).toBe(0);
    expect(hit("2026-10-29T04:00:00Z", "2026-10-30T04:01:00Z")).toBe(1);
    expect(hit("2026-11-02T04:59:00Z", "2026-11-03T05:00:00Z")).toBe(1);
    expect(hit("2026-11-02T05:00:00Z", "2026-11-03T05:00:00Z")).toBe(0);
  });

  it("reads floating times in the reference zone", () => {
    expect(expand(fixture("floating"))).toMatchObject([
      { start: "2026-10-31T09:00:00-04:00", timeZone: null },
      { start: "2026-11-01T09:00:00-05:00" },
      { start: "2026-11-02T09:00:00-05:00" },
    ]);
    expect(expand(fixture("floating"), AUTUMN, "Asia/Tokyo")[0]?.start).toBe(
      "2026-10-31T09:00:00+09:00",
    );
  });
});

describe("time zones", () => {
  it("resolves TZIDs without a VTIMEZONE, with UNTIL and EXDATE", () => {
    const list = expand(fixture("no-vtimezone"));
    expect(list.map((o) => [o.start, o.end])).toEqual([
      ["2026-10-24T12:00:00-07:00", "2026-10-24T17:00:00-04:00"],
      ["2026-11-07T12:00:00-07:00", "2026-11-07T16:00:00-05:00"],
      ["2026-11-14T12:00:00-07:00", "2026-11-14T16:00:00-05:00"],
    ]);
    // Exactly two hours long each time, as the first one is.
    expect(list.map((o) => o.endMs - o.startMs)).toEqual(
      Array(3).fill(2 * 3_600_000),
    );
  });

  it("understands Apple's GMT-0400 style names", () => {
    const [o] = expand(
      event("DTSTART;TZID=GMT-0400:20261007T120000", "DURATION:PT1H"),
    );
    expect(o).toMatchObject({
      start: "2026-10-07T12:00:00-04:00",
      end: "2026-10-07T13:00:00-04:00",
      timeZone: "Etc/GMT+4",
    });
    const [half] = expand(event("DTSTART;TZID=GMT+0530:20261007T120000"));
    expect(half).toMatchObject({
      start: "2026-10-07T12:00:00+05:30",
      timeZone: null,
    });
  });

  it("uses a VTIMEZONE whose name is not IANA", () => {
    const ics = calendar(
      ...zone("Synthetic Zone", "+0300"),
      ...vevent("DTSTART;TZID=Synthetic Zone:20261007T120000"),
    );
    expect(expand(ics)[0]).toMatchObject({
      start: "2026-10-07T12:00:00+03:00",
      timeZone: null,
    });
  });

  it("does not let one resource's VTIMEZONE affect another", () => {
    const at = "DTSTART;TZID=America/Chicago:20261007T120000";
    const odd = calendar(...zone("America/Chicago", "+0300"), ...vevent(at));
    expect(expand(odd)[0]?.start).toBe("2026-10-07T12:00:00+03:00");
    expect(expand(event(at))[0]?.start).toBe("2026-10-07T12:00:00-05:00");
    expect(ICAL.TimezoneService.has("America/Chicago")).toBe(false);
  });
});

describe("unusable input", () => {
  const SECRET = "Synthetic-secret";

  it.each([
    ["text that is not iCalendar", SECRET],
    ["an empty text", ""],
    ["a truncated text", `BEGIN:VCALENDAR\r\nSUMMARY:${SECRET}`],
    ["a bad date", event(`DTSTART:${SECRET}`)],
    ["a bad rule", event("DTSTART:20261007T120000Z", `RRULE:FREQ=${SECRET}`)],
    ["an event without a start", event(`SUMMARY:${SECRET}`)],
    ["an unknown TZID", event(`DTSTART;TZID=${SECRET}:20261007T120000`)],
    [
      "a rule that explodes",
      event("DTSTART:19900101T000000Z", "RRULE:FREQ=SECONDLY"),
    ],
  ])("counts one unreadable event, without content, for %s", (_, ics) => {
    expect(expandIcs(ics, AUTUMN, NEW_YORK)).toEqual({
      occurrences: [],
      unreadable: 1,
    });
  });

  it("throws for an unknown reference zone, which no text is at fault for", () => {
    expect(() => expandIcs(event(), AUTUMN, "Synthetic/Nowhere")).toThrow(
      ExpandError,
    );
  });

  it("gives up on a rule that walks on without matching", () => {
    const rule = "FREQ=SECONDLY;BYMONTH=2;BYMONTHDAY=30";
    const ics = event("DTSTART:20261007T120000Z", `RRULE:${rule}`);
    expect(() => expand(ics)).toThrow(ExpandError);
  });

  it.each([
    "FREQ=DAILY;BYMONTH=2;BYMONTHDAY=30",
    "FREQ=DAILY;INTERVAL=2000000000",
    "FREQ=YEARLY;INTERVAL=2000000000",
  ])("stops at the window's end for %s", (rule) => {
    const ics = event("DTSTART:20261007T120000Z", `RRULE:${rule}`);
    expect(expand(ics)).toHaveLength(1);
  });

  it("returns only the first instance of a yearly rule that never matches", () => {
    const ics = event(
      "DTSTART:20261007T120000Z",
      "RRULE:FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=30",
    );
    expect(expand(ics)).toHaveLength(1);
  });
});

describe("recurrence rules (RFC 5545 3.3.10)", () => {
  const WIDE = range("2025-01-01T00:00:00Z", "2030-01-01T00:00:00Z");
  /** The UTC dates a rule gives, up to `to`. */
  const dates = (dtstart: string, rule: string, from: string, to: string) =>
    expand(
      event(`DTSTART:${dtstart}T120000Z`, `RRULE:${rule}`),
      range(`${from}T00:00:00Z`, `${to}T00:00:00Z`),
    ).map((o) => o.start.slice(0, 10));

  it("ignores a February 29 that does not exist", () => {
    const ics = event("DTSTART;VALUE=DATE:20240229", "RRULE:FREQ=YEARLY");
    const year = range("2026-01-01T00:00:00Z", "2027-01-01T00:00:00Z");
    expect(expand(ics, year)).toEqual([]);
    expect(expand(ics, WIDE).map((o) => o.start)).toEqual(["2028-02-29"]);
  });

  it.each([
    [
      "FREQ=YEARLY;BYMONTH=1,6,12;BYMONTHDAY=31",
      "20260131",
      ["2026-01-31", "2026-12-31", "2027-01-31", "2027-12-31"],
    ],
    [
      "FREQ=YEARLY;INTERVAL=3;BYMONTH=2,8;BYMONTHDAY=-1",
      "20260228",
      // 2027 is not in the interval.
      ["2026-02-28", "2026-08-31"],
    ],
    [
      "FREQ=YEARLY;BYMONTH=1,4,7,10;BYMONTHDAY=31",
      "20260131",
      [
        "2026-01-31",
        "2026-07-31",
        "2026-10-31",
        "2027-01-31",
        "2027-07-31",
        "2027-10-31",
      ],
    ],
    [
      "FREQ=MONTHLY;BYMONTH=3,6,9,12;BYDAY=3FR;COUNT=3",
      "20260619",
      ["2026-06-19", "2026-09-18", "2026-12-18"],
    ],
    [
      "FREQ=MONTHLY;BYMONTH=12,1;BYMONTHDAY=15",
      "20260115",
      ["2026-01-15", "2026-12-15", "2027-01-15", "2027-12-15"],
    ],
    [
      "FREQ=MONTHLY;INTERVAL=5;BYMONTH=1,6,11",
      "20260115",
      ["2026-01-15", "2026-06-15", "2026-11-15"],
    ],
    [
      "FREQ=WEEKLY;BYDAY=MO,WE,FR;BYSETPOS=-1;COUNT=3",
      "20260102",
      ["2026-01-02", "2026-01-09", "2026-01-16"],
    ],
    [
      "FREQ=MONTHLY;BYMONTHDAY=10,20;BYSETPOS=2;COUNT=3",
      "20260120",
      ["2026-01-20", "2026-02-20", "2026-03-20"],
    ],
    [
      "FREQ=YEARLY;BYMONTH=3,9;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1;COUNT=3",
      "20260930",
      ["2026-09-30", "2027-09-30"],
    ],
    [
      "FREQ=MONTHLY;BYDAY=2SA,1FR;BYSETPOS=-2;COUNT=3",
      "20250704",
      // July, August and September 2025.
      ["2025-07-04", "2025-08-01", "2025-09-05"],
    ],
    [
      "FREQ=YEARLY;BYWEEKNO=20;COUNT=3",
      "20260511",
      ["2026-05-11", "2027-05-17"],
    ],
    [
      "FREQ=YEARLY;BYWEEKNO=20;BYDAY=MO;COUNT=3",
      "20260511",
      ["2026-05-11", "2027-05-17"],
    ],
    [
      "FREQ=YEARLY;BYWEEKNO=1;BYDAY=MO;COUNT=3",
      "20251229",
      ["2025-12-29", "2027-01-04"],
    ],
    [
      "FREQ=YEARLY;BYMONTHDAY=1;COUNT=3",
      "20261001",
      ["2026-10-01", "2026-11-01", "2026-12-01"],
    ],
    [
      "FREQ=YEARLY;BYDAY=20MO;COUNT=3",
      "20260518",
      ["2026-05-18", "2027-05-17"],
    ],
    [
      "FREQ=YEARLY;BYMONTH=1;BYDAY=SU;BYMONTHDAY=-7,-6,-5,-4,-3,-2,-1;COUNT=3",
      "20260125",
      ["2026-01-25", "2027-01-31"],
    ],
    [
      "FREQ=YEARLY;BYYEARDAY=1,-1;COUNT=3",
      "20260101",
      ["2026-01-01", "2026-12-31", "2027-01-01"],
    ],
    [
      "FREQ=DAILY;BYMONTHDAY=-1;COUNT=3",
      "20260131",
      ["2026-01-31", "2026-02-28", "2026-03-31"],
    ],
    // DTSTART counts towards COUNT even when the rule does not match it.
    ["FREQ=WEEKLY;BYDAY=FR;COUNT=2", "20260101", ["2026-01-01", "2026-01-02"]],
  ])("computes %s", (rule, dtstart, expected) => {
    expect(dates(dtstart, rule, "2025-01-01", "2028-01-01")).toEqual(expected);
  });

  it("keeps every time of day in a BYHOUR list", () => {
    const ics = event(
      "DTSTART:20260104T080000Z",
      "RRULE:FREQ=YEARLY;BYMONTH=1;BYDAY=SU;BYHOUR=8,9;COUNT=4",
    );
    expect(expand(ics, WIDE).map((o) => o.start.slice(0, 16))).toEqual([
      "2026-01-04T08:00",
      "2026-01-04T09:00",
      "2026-01-11T08:00",
      "2026-01-11T09:00",
    ]);
  });

  it("expands rules finer than a day", () => {
    const ics = event(
      "DTSTART:20261007T220000Z",
      "RRULE:FREQ=HOURLY;INTERVAL=2;BYMINUTE=0,30;COUNT=5",
    );
    expect(expand(ics).map((o) => o.start.slice(8, 16))).toEqual([
      "07T22:00",
      "07T22:30",
      "08T00:00",
      "08T00:30",
      "08T02:00",
    ]);
  });

  it.each([
    "FREQ=MONTHLY;BYWEEKNO=2",
    "FREQ=MONTHLY;BYYEARDAY=2",
    "FREQ=WEEKLY;BYMONTHDAY=2",
    "FREQ=WEEKLY;BYDAY=2MO",
    "FREQ=YEARLY;BYWEEKNO=2;BYDAY=1MO",
    "FREQ=MONTHLY;BYMONTHDAY=0",
    "FREQ=MONTHLY;BYDAY=MO;BYSETPOS=0",
    "FREQ=DAILY;BYSECOND=60",
    "FREQ=YEARLY;RSCALE=CHINESE",
  ])("refuses %s", (rule) => {
    const ics = event("DTSTART:20261007T120000Z", `RRULE:${rule}`);
    expect(() => expand(ics)).toThrow(ExpandError);
  });

  it("accepts a trailing semicolon", () => {
    const ics = event("DTSTART:20261007T120000Z", "RRULE:FREQ=DAILY;COUNT=2;");
    expect(expand(ics)).toHaveLength(2);
  });
});

describe("DURATION and end", () => {
  const ends = (...lines: string[]) =>
    expand(event(...lines)).map((o) => [o.start, o.end]);

  it("applies a DURATION in days as a nominal length to every instance", () => {
    expect(
      ends(
        "DTSTART;TZID=America/New_York:20261024T090000",
        "DURATION:P1D",
        "RRULE:FREQ=WEEKLY;COUNT=2",
      )[1],
    ).toEqual(["2026-10-31T09:00:00-04:00", "2026-11-01T09:00:00-05:00"]);
    expect(
      ends(
        "DTSTART;TZID=America/New_York:20261031T090000",
        "DURATION:P1D",
        "RRULE:FREQ=WEEKLY;COUNT=2",
      )[1],
    ).toEqual(["2026-11-07T09:00:00-05:00", "2026-11-08T09:00:00-05:00"]);
  });

  it("does the same for a THISANDFUTURE length and an RDATE period", () => {
    const ics = calendar(
      ...vevent(
        "DTSTART;TZID=America/New_York:20261024T090000",
        "DURATION:PT1H",
        "RRULE:FREQ=WEEKLY;COUNT=2",
      ),
      ...vevent(
        "RECURRENCE-ID;RANGE=THISANDFUTURE:20261024T130000Z",
        "DTSTART;TZID=America/New_York:20261024T090000",
        "DURATION:P1D",
      ),
    );
    expect(expand(ics)[1]?.end).toBe("2026-11-01T09:00:00-05:00");
    const period = ends(
      "DTSTART;TZID=America/New_York:20261001T090000",
      "DURATION:PT1H",
      "RDATE;VALUE=PERIOD;TZID=America/New_York:20261031T090000/P1D",
    );
    expect(period[1]?.[1]).toBe("2026-11-01T09:00:00-05:00");
  });

  it("ends in the second pass of a repeated hour", () => {
    const [o] = expand(
      event("DTSTART;TZID=America/New_York:20261101T003000", "DURATION:PT2H"),
    );
    expect(o?.end).toBe("2026-11-01T01:30:00-05:00");
    expect((o?.endMs ?? 0) - (o?.startMs ?? 0)).toBe(2 * 3_600_000);
  });

  it.each(["DTEND:20261006T130000Z", "DURATION:-P1D"])(
    "keeps an event that ends before it starts: %s",
    (end) => {
      const day = range("2026-10-07T04:00:00Z", "2026-10-08T04:00:00Z");
      expect(
        expand(event("DTSTART:20261007T120000Z", end), day).map((o) => [
          o.start,
          o.end,
        ]),
      ).toEqual([["2026-10-07T12:00:00+00:00", "2026-10-07T12:00:00+00:00"]]);
    },
  );

  it("keeps a series whose DTEND is long before its start", () => {
    const ics = event(
      "DTSTART:20261001T120000Z",
      "DTEND:20250101T120000Z",
      "RRULE:FREQ=DAILY",
    );
    const day = range("2026-10-20T00:00:00Z", "2026-10-21T00:00:00Z");
    expect(expand(ics, day)).toHaveLength(1);
  });
});

describe("local times on a zoned series", () => {
  const CHICAGO = "DTSTART;TZID=America/Chicago:20261026T180000";

  it("reads UNTIL without Z in the series' zone", () => {
    const ics = event(CHICAGO, "RRULE:FREQ=WEEKLY;UNTIL=20261102T180000");
    expect(expand(ics)).toHaveLength(2);
    const daily = event(
      "DTSTART;TZID=America/Los_Angeles:20261007T180000",
      "RRULE:FREQ=DAILY;UNTIL=20261009T180000",
    );
    expect(expand(daily)).toHaveLength(3);
  });

  it.each([
    ["EXDATE:20261102T180000", ["10-26T18"]],
    ["RDATE:20261104T180000", ["10-26T18", "11-02T18", "11-04T18"]],
  ])("reads %s in the series' zone", (line, expected) => {
    const ics = event(CHICAGO, "RRULE:FREQ=WEEKLY;COUNT=2", line);
    expect(expand(ics).map((o) => o.start.slice(5, 13))).toEqual(expected);
  });

  it("reads RECURRENCE-ID and DTEND in the series' zone", () => {
    const ics = calendar(
      ...vevent(CHICAGO, "DTEND:20261026T190000", "RRULE:FREQ=WEEKLY;COUNT=2"),
      ...vevent(
        "RECURRENCE-ID:20261102T180000",
        "DTSTART;TZID=America/Chicago:20261103T180000",
      ),
    );
    expect(expand(ics).map((o) => [o.start, o.end])).toEqual([
      ["2026-10-26T18:00:00-05:00", "2026-10-26T19:00:00-05:00"],
      ["2026-11-03T18:00:00-06:00", "2026-11-03T18:00:00-06:00"],
    ]);
  });
});

describe("VTIMEZONE", () => {
  const observance = (
    kind: string,
    from: string,
    to: string,
    ...at: string[]
  ) => [
    `BEGIN:${kind}`,
    `TZOFFSETFROM:${from}`,
    `TZOFFSETTO:${to}`,
    ...at,
    `END:${kind}`,
  ];
  const defined = (tzid: string, ...parts: string[][]) => [
    "BEGIN:VTIMEZONE",
    `TZID:${tzid}`,
    ...parts.flat(),
    "END:VTIMEZONE",
  ];
  const startsAt = (tz: string[], at: string, tzid = "Synthetic") =>
    expand(
      calendar(...tz, ...vevent(`DTSTART;TZID=${tzid}:${at}`)),
      range("2025-01-01T00:00:00Z", "2028-01-01T00:00:00Z"),
    )[0]?.start;

  it("reads every value of an RDATE, and DTSTART as an onset", () => {
    const tz = defined(
      "Synthetic",
      observance(
        "DAYLIGHT",
        "-0500",
        "-0400",
        "DTSTART:20240310T020000",
        "RDATE:20250309T020000,20260308T020000",
      ),
      observance(
        "STANDARD",
        "-0400",
        "-0500",
        "DTSTART:20241103T020000",
        "RDATE:20251102T020000,20261101T020000",
      ),
    );
    expect(startsAt(tz, "20260601T120000")).toBe("2026-06-01T12:00:00-04:00");
    expect(startsAt(tz, "20261201T120000")).toBe("2026-12-01T12:00:00-05:00");
    expect(startsAt(tz, "20250101T120000")).toBe("2025-01-01T12:00:00-05:00");
    expect(startsAt(tz, "20240601T120000")).toBeUndefined();
  });

  it("stops a zone rule at its UTC UNTIL", () => {
    const tz = defined(
      "Synthetic",
      observance("STANDARD", "+0100", "+0100", "DTSTART:20200101T000000"),
      observance(
        "DAYLIGHT",
        "+0100",
        "+0200",
        "DTSTART:20200329T020000",
        "RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU;UNTIL=20260329T010000Z",
      ),
      observance(
        "STANDARD",
        "+0200",
        "+0100",
        "DTSTART:20201025T030000",
        "RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU",
      ),
    );
    expect(startsAt(tz, "20260601T120000")).toBe("2026-06-01T12:00:00+02:00");
    expect(startsAt(tz, "20270601T120000")).toBe("2027-06-01T12:00:00+01:00");
  });

  it.each(["DTSTART", "TZOFFSETFROM", "TZOFFSETTO"])(
    "resolves by name when an observance has no %s",
    (missing) => {
      const parts = observance(
        "STANDARD",
        "+0300",
        "+0300",
        "DTSTART:19700101T000000",
      ).filter((line) => !line.startsWith(missing));
      const named = defined("America/New_York", parts);
      expect(startsAt(named, "20261007T010000", "America/New_York")).toBe(
        "2026-10-07T01:00:00-04:00",
      );
      const unnamed = defined("Synthetic", parts);
      expect(() => startsAt(unnamed, "20261007T010000")).toThrow(ExpandError);
    },
  );
});

describe("never a silent omission (AC5)", () => {
  const at = "DTSTART:20261007T120000Z";

  it.each(["BEGIN:VEVENT ", "BEGIN:vevent\t"])(
    "reads %j as a VEVENT",
    (begin) => {
      const ics = calendar(...vevent(at), ...vevent(at)).replace(
        "BEGIN:VEVENT",
        begin,
      );
      expect(expand(ics)).toHaveLength(2);
    },
  );

  it.each([
    [
      "a BEGIN with a parameter",
      calendar(...vevent(at), "BEGIN;X=1:VEVENT", "UID:b", at, "END:VEVENT"),
    ],
    [
      "a nested VEVENT",
      calendar("BEGIN:VEVENT", "UID:a", at, ...vevent(at), "END:VEVENT"),
    ],
    [
      "an END that matches no BEGIN",
      calendar("BEGIN:VEVENT", "UID:a", at, "END:VALARM"),
    ],
  ])("throws for %s", (_, ics) => {
    expect(() => expand(ics)).toThrow(ExpandError);
  });

  it.each([
    "DTSTART:20260231T120000Z",
    "DTSTART:20261345T120000Z",
    "DTSTART:20261007T120000+0900",
    "DTSTART:20261007T250000Z",
    "DTSTART;VALUE=DATE:20260230",
    "DTSTART;TZID=America/Chicago:20261007T126000",
  ])("throws for %s", (line) => {
    expect(() => expand(event(line))).toThrow(ExpandError);
  });

  it.each([
    "DTEND:20261131T120000Z",
    "EXDATE:20261007T120000Z,20261131T120000Z",
    "RDATE;VALUE=PERIOD:20261007T120000Z/20261131T120000Z",
    "RRULE:FREQ=DAILY;UNTIL=20261131T120000Z",
    "RECURRENCE-ID:20261131T120000Z",
  ])("throws for %s", (line) => {
    expect(() => expand(event(at, line))).toThrow(ExpandError);
  });

  it("validates a date on a folded line with a quoted parameter", () => {
    const ics = event('DTSTART;X-NOTE="a:b;c":202610', " 07T120000Z");
    expect(expand(ics)[0]?.start).toBe("2026-10-07T12:00:00+00:00");
  });

  const weekly = vevent(
    "DTSTART;TZID=America/New_York:20261005T180000",
    "RRULE:FREQ=WEEKLY;COUNT=4",
  );

  it("resolves a date-only THISANDFUTURE id to that day's instance", () => {
    const ics = calendar(
      ...weekly,
      ...vevent(
        "RECURRENCE-ID;VALUE=DATE;RANGE=THISANDFUTURE:20261012",
        "DTSTART;TZID=America/New_York:20261012T190000",
      ),
    );
    expect(expand(ics).map((o) => o.start.slice(5, 16))).toEqual([
      "10-05T18:00",
      "10-12T19:00",
      "10-19T19:00",
      "10-26T19:00",
    ]);
  });

  it("throws for a date-only id on a series with several times a day", () => {
    const ics = calendar(
      ...vevent("DTSTART:20261005T080000Z", "RRULE:FREQ=HOURLY;COUNT=4"),
      ...vevent(
        "RECURRENCE-ID;VALUE=DATE:20261005",
        "DTSTART:20261005T190000Z",
      ),
    );
    expect(() => expand(ics)).toThrow(ExpandError);
  });

  const version = (hour: number, ...lines: string[]) =>
    vevent(
      "RECURRENCE-ID:20261007T120000Z",
      `DTSTART:20261007T${hour}0000Z`,
      ...lines,
    );
  const newer = version(15, "SEQUENCE:5", "DTSTAMP:20260101T000000Z");
  const older = version(16, "SEQUENCE:1", "DTSTAMP:20260301T000000Z");
  const early = version(15, "DTSTAMP:20260201T000000Z");
  const earlier = version(16, "DTSTAMP:20260101T000000Z");

  it.each([
    ["SEQUENCE, newer first", [...newer, ...older]],
    ["SEQUENCE, newer last", [...older, ...newer]],
    ["DTSTAMP, newer first", [...early, ...earlier]],
  ])("keeps the newer of two overrides by %s", (_, overrides) => {
    const ics = calendar(
      ...vevent(at, "RRULE:FREQ=DAILY;COUNT=1"),
      ...overrides,
    );
    expect(expand(ics).map((o) => o.start)).toEqual([
      "2026-10-07T15:00:00+00:00",
    ]);
  });
});

describe("bounds", () => {
  const series = (count: number) =>
    calendar(
      ...Array.from({ length: count }, (_, i) => [
        "BEGIN:VEVENT",
        `UID:${i}`,
        "DTSTART:20261007T120000Z",
        "RRULE:FREQ=SECONDLY;COUNT=99999",
        "END:VEVENT",
      ]).flat(),
    );

  it("shares one instance budget across the whole text", () => {
    expect(() => expand(series(3))).toThrow(ExpandError);
  });

  it("charges one step for each instance of a rule finer than a day", () => {
    const ics = event(
      "DTSTART:20261007T120000Z",
      "RRULE:FREQ=SECONDLY;COUNT=200000",
    );
    expect(expand(ics)).toHaveLength(200_000);
  });

  it("refuses a rule with more times per day than the budget", () => {
    const all = (n: number) => Array.from({ length: n }, (_, i) => i).join();
    const ics = event(
      "DTSTART:20260101T000000Z",
      `RRULE:FREQ=YEARLY;BYDAY=MO,TU,WE,TH,FR,SA,SU;BYHOUR=${all(24)};` +
        `BYMINUTE=${all(60)};BYSECOND=${all(60)}`,
    );
    expect(() => expand(ics)).toThrow(ExpandError);
  });

  const PARIS = "DTSTART;TZID=Europe/Paris:20261007T120000";
  const hang = () =>
    vi
      .spyOn(Intl.DateTimeFormat.prototype, "formatToParts")
      .mockImplementation(() => {
        for (;;);
      });

  it("cuts off work that never returns", { timeout: 20_000 }, () => {
    const spy = hang();
    // The single event comes last in the text, and is still read.
    const ics = calendar(
      ...one("hangs", PARIS, "RRULE:FREQ=DAILY"),
      ...one("single", "DTSTART:20261007T120000Z"),
    );
    const failures: Failures = new Map();
    const first = expandIcs(ics, AUTUMN, NEW_YORK, failures);
    expect(first.unreadable).toBe(1);
    expect(first.occurrences.map((o) => o.uid)).toEqual(["single"]);

    // The next call does not pay for it again, nor for any wider window.
    const wider = range("2026-09-01T00:00:00Z", "2027-01-01T00:00:00Z");
    const began = performance.now();
    expect(expandIcs(ics, AUTUMN, NEW_YORK, failures)).toEqual(first);
    expect(expandIcs(ics, wider, NEW_YORK, failures).unreadable).toBe(1);
    expect(performance.now() - began).toBeLessThan(1000);

    // What ran out of time in one window is tried again in another.
    spy.mockRestore();
    const october = range("2026-10-01T00:00:00Z", "2026-11-01T00:00:00Z");
    expect(expandIcs(ics, october, NEW_YORK, failures).unreadable).toBe(0);
  });

  it.each([
    ["an event", "UID:slow"],
    ["the calendar around the events", "VERSION:2.0"],
  ])(
    "does not read %s again if slow to parse",
    {
      timeout: 20_000,
    },
    (_, slow) => {
      const parse = ICAL.parse;
      const spy = vi.spyOn(ICAL, "parse").mockImplementation((text) => {
        if (text.includes(slow)) for (;;);
        return parse(text);
      });
      const ics = calendar(
        ...one("slow", "DTSTART:20261007T120000Z"),
        ...one("fine", "DTSTART:20261007T120000Z"),
      );
      const failures: Failures = new Map();
      expect(
        expandIcs(ics, AUTUMN, NEW_YORK, failures).unreadable,
      ).toBeTruthy();
      // Parsing does not depend on the window, so no window pays for it again.
      const past = range("2020-01-01T00:00:00Z", "2020-02-01T00:00:00Z");
      const began = performance.now();
      expect(expandIcs(ics, past, NEW_YORK, failures).unreadable).toBe(1);
      expect(performance.now() - began).toBeLessThan(1000);
      spy.mockRestore();
    },
  );

  it("blames nothing for time that others took", { timeout: 20_000 }, () => {
    const spy = hang();
    // As if the event had only just begun when the time ran out.
    const clock = vi.spyOn(performance, "now").mockReturnValue(0);
    const failures: Failures = new Map();
    expect(expandIcs(event(PARIS), AUTUMN, NEW_YORK, failures)).toEqual({
      occurrences: [],
      unreadable: 1,
    });
    expect(failures.size).toBe(0);
    clock.mockRestore();
    spy.mockRestore();
  });

  it("caches one formatter for a zone name in any letter case", () => {
    const spy = vi.spyOn(Intl, "DateTimeFormat");
    for (const tzid of ["Europe/Oslo", "EUROPE/OSLO", "europe/oslo"]) {
      expand(event(`DTSTART;TZID=${tzid}:20261007T120000`));
    }
    expect(spy.mock.calls.length).toBeLessThanOrEqual(1);
    spy.mockRestore();
  });
});

describe("one unreadable event among others (D5)", () => {
  const at = "DTSTART:20261007T120000Z";
  const read = (ics: string) => {
    const { occurrences, unreadable } = expandIcs(ics, AUTUMN, NEW_YORK);
    return { uids: occurrences.map((o) => o.uid).sort(), unreadable };
  };

  it.each([
    ["a bad date", ["DTSTART:20260231T120000Z"]],
    ["a line without a colon", [at, "Synthetic garbage"]],
    ["a bad rule", [at, "RRULE:FREQ=NEVER"]],
    ["no start", ["SUMMARY:x"]],
    ["an unknown TZID", ["DTSTART;TZID=Synthetic/Nowhere:20261007T120000"]],
    ["too much work", [at, "RRULE:FREQ=SECONDLY"]],
  ])("returns the others and counts %s", (_, lines) => {
    const ics = calendar(
      ...one("a", at),
      ...one("bad", ...lines),
      ...one("c", at, "RRULE:FREQ=DAILY;COUNT=2"),
    );
    expect(read(ics)).toEqual({ uids: ["a", "c", "c"], unreadable: 1 });
  });

  const open = (uid: string, ...lines: string[]) => [
    "BEGIN:VEVENT",
    `UID:${uid}`,
    at,
    ...lines,
  ];
  const broken = (...lines: string[]) => one("bad", at, ...lines);

  it.each([
    ["a stray END", broken("DESCRIPTION:x", "END")],
    ["a stray BEGIN", broken("DESCRIPTION:x", "Begin: 7pm")],
    ["a BEGIN without a component", broken("DESCRIPTION:x", "BEGIN: at 7")],
    ["an END of nothing", broken("END:VALARM")],
    ["an END:VEVENT of its own", broken("END:VEVENT", "SUMMARY:x", "more")],
    ["an alarm without an end", broken("BEGIN:VALARM", "ACTION:DISPLAY")],
    ["a calendar inside", broken("BEGIN:VCALENDAR")],
    ["an END:VCALENDAR", broken("DESCRIPTION:x", "END:VCALENDAR", "more")],
    [
      "an empty calendar pasted in",
      broken("BEGIN:VCALENDAR", "VERSION:2.0", "END:VCALENDAR"),
    ],
    ["no END:VEVENT", open("bad")],
  ])("returns the events around %s", (_, bad) => {
    const ics = calendar(...one("a", at), ...bad, ...one("c", at));
    expect(read(ics)).toEqual({ uids: ["a", "c"], unreadable: 1 });
  });

  it("returns the events around one with a whole calendar pasted in", () => {
    const pasted = calendar(...one("pasted", at)).split("\r\n");
    const ics = calendar(
      ...one("a", at),
      ...broken(...pasted),
      ...one("c", at),
    );
    // The pasted event can't be told from a real one, so it is counted too.
    expect(read(ics)).toEqual({ uids: ["a", "c"], unreadable: 2 });
  });

  it("still refuses a text of several calendars", () => {
    const ics = [calendar(...one("a", at)), calendar(...one("b", at))];
    expect(read(ics.join("\r\n"))).toEqual({ uids: [], unreadable: 1 });
  });

  it("reads series in several zones that end in the year 9999", () => {
    const zones = ["-0500", "-0600", "-0700"].map((offset, i) => [
      "BEGIN:VTIMEZONE",
      `TZID:Zone ${i}`,
      "BEGIN:STANDARD",
      "DTSTART:20071104T020000",
      "RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU",
      `TZOFFSETFROM:${offset}`,
      `TZOFFSETTO:${offset}`,
      "END:STANDARD",
      "BEGIN:DAYLIGHT",
      "DTSTART:20070311T020000",
      "RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU",
      `TZOFFSETFROM:${offset}`,
      `TZOFFSETTO:${offset}`,
      "END:DAYLIGHT",
      "END:VTIMEZONE",
    ]);
    const series = zones.map((_, i) =>
      one(
        `s${i}`,
        `DTSTART;TZID=Zone ${i}:20261007T120000`,
        "RRULE:FREQ=WEEKLY;UNTIL=99991231T235959Z",
      ),
    );
    const { unreadable, extent, occurrences } = expandIcs(
      calendar(...zones.flat(), ...series.flat()),
      AUTUMN,
      NEW_YORK,
    );
    expect(unreadable).toBe(0);
    expect(new Set(occurrences.map((o) => o.uid)).size).toBe(3);
    expect(extent?.end).toBeGreaterThanOrEqual(Date.parse("9999-12-31"));
  });

  it("returns the others when the last event has no END:VEVENT", () => {
    const ics = calendar(...one("a", at), ...open("bad"));
    expect(read(ics)).toEqual({ uids: ["a"], unreadable: 1 });
  });

  it("leaves out the series of an override damaged before its UID", () => {
    const ics = calendar(
      ...one("series", at, "RRULE:FREQ=DAILY;COUNT=3"),
      "BEGIN:VEVENT",
      "RECURRENCE-ID:20261008T120000Z",
      at,
      "STATUS:CANCELLED",
      "Begin: 7pm",
      "UID:series",
      "END:VEVENT",
      ...one("other", at),
    );
    expect(read(ics)).toEqual({ uids: ["other"], unreadable: 1 });
  });

  it("finds the UID of an override cut short by its own END:VEVENT", () => {
    const ics = calendar(
      ...one("series", at, "RRULE:FREQ=DAILY;COUNT=3"),
      "BEGIN:VEVENT",
      "RECURRENCE-ID:20261008T120000Z",
      at,
      "DESCRIPTION:x",
      "END:VEVENT",
      "UID:series",
      "END:VEVENT",
      ...one("other", at),
    );
    expect(read(ics)).toEqual({ uids: ["other"], unreadable: 1 });
  });

  it("matches an override to its series however the UID is escaped", () => {
    const ics = calendar(
      ...one("a\\,b", at, "RRULE:FREQ=DAILY;COUNT=2"),
      ...one(
        "a,b",
        "RECURRENCE-ID:20261007T120000Z",
        "DTSTART:20261020T120000Z",
      ),
    );
    expect(expand(ics).map((o) => [o.uid, o.start.slice(0, 10)])).toEqual([
      ["a,b", "2026-10-08"],
      ["a,b", "2026-10-20"],
    ]);
  });

  it("leaves out the whole series of a bad override, counted once", () => {
    // Without its override the series would report the instance it replaced.
    const ics = calendar(
      ...one("series", at, "RRULE:FREQ=DAILY;COUNT=3"),
      ...one("series", "RECURRENCE-ID:20261008T120000Z", "DTSTART:garbage"),
      ...one("series", "RECURRENCE-ID:20261009T120000Z", "DTSTART:garbage"),
      ...one("other", at),
    );
    expect(read(ics)).toEqual({ uids: ["other"], unreadable: 1 });
  });

  it("counts each VEVENT without a UID", () => {
    const ics = calendar(
      ...one(undefined, at),
      ...one(undefined, at),
      ...one("other", at),
    );
    expect(read(ics)).toEqual({ uids: ["other"], unreadable: 2 });
  });

  it("does not take the UID of an alarm for the event's", () => {
    const alarm = ["BEGIN:VALARM", "UID:alarm", "END:VALARM"];
    const ics = calendar(
      ...one("bad", ...alarm, "DTSTART:garbage"),
      ...one("good", ...alarm, at),
    );
    expect(read(ics)).toEqual({ uids: ["good"], unreadable: 1 });
  });

  it("resolves a TZID by name when its VTIMEZONE can't be parsed", () => {
    const broken = (tzid: string) => [
      "BEGIN:VTIMEZONE",
      `TZID:${tzid}`,
      "BEGIN:STANDARD",
      "DTSTART:garbage",
      "END:STANDARD",
      "END:VTIMEZONE",
    ];
    const ics = calendar(
      ...broken("Europe/Paris"),
      ...broken("Synthetic zone"),
      ...one("named", "DTSTART;TZID=Europe/Paris:20261007T120000"),
      ...one("unnamed", "DTSTART;TZID=Synthetic zone:20261007T120000"),
    );
    expect(read(ics)).toEqual({ uids: ["named"], unreadable: 1 });
  });

  it("counts a calendar property that can't be parsed, and reads on", () => {
    const ics = calendar("Synthetic garbage", ...one("a", at));
    expect(read(ics)).toEqual({ uids: ["a"], unreadable: 1 });
  });

  it.each([
    ["an event outside VCALENDAR", `${calendar()}\r\nUID:stray`],
    ["a second calendar", `${calendar()}\r\n${calendar(...one("a", at))}`],
    ["a calendar inside a calendar", calendar(calendar(...one("a", at)))],
  ])("counts the whole text once for %s", (_, ics) => {
    expect(read(ics)).toEqual({ uids: [], unreadable: 1 });
  });

  it("counts every series that no longer fits the shared budget", () => {
    const many = Array.from({ length: 5 }, (_, i) =>
      one(`${i}`, at, "RRULE:FREQ=SECONDLY;COUNT=99999"),
    ).flat();
    const found = expandIcs(
      calendar(...many, ...one("single", at)),
      AUTUMN,
      NEW_YORK,
    );
    expect(found.unreadable).toBe(3);
    expect(found.occurrences).toHaveLength(2 * 99_999 + 1);
  });

  it("does not let an abandoned VTIMEZONE walk mislead a later series", () => {
    // Too many changes to walk, so every event in the zone must be unreadable.
    const rules = Array.from(
      { length: 4000 },
      () => "RRULE:FREQ=YEARLY;BYMONTH=1;BYMONTHDAY=1",
    );
    const ics = calendar(
      "BEGIN:VTIMEZONE",
      "TZID:Synthetic",
      "BEGIN:STANDARD",
      "DTSTART:19700101T000000",
      "TZOFFSETFROM:+0100",
      "TZOFFSETTO:+0100",
      ...rules,
      "END:STANDARD",
      "END:VTIMEZONE",
      ...one("a", "DTSTART;TZID=Synthetic:20261007T120000"),
      ...one("b", "DTSTART;TZID=Synthetic:20261007T120000"),
    );
    expect(read(ics)).toEqual({ uids: [], unreadable: 2 });
  });
});

describe("work that fails (D5, D7)", () => {
  const at = "DTSTART:20261007T120000Z";
  const list = (n: number) => Array.from({ length: n }, (_, i) => i).join();
  /** Too many instances to walk, which shows only on the way. */
  const DENSE = `RRULE:FREQ=DAILY;BYHOUR=${list(24)};BYMINUTE=${list(60)}`;
  const many = (n: number, rule: string) =>
    Array.from({ length: n }, (_, i) =>
      one(`bad${i}`, "DTSTART:20200101T000000Z", rule),
    ).flat();
  const weekly = one("weekly", at, "RRULE:FREQ=WEEKLY;COUNT=2");
  const run = (ics: string, failures: Failures, window = AUTUMN) => {
    const began = performance.now();
    const found = expandIcs(ics, window, NEW_YORK, failures);
    return {
      ms: performance.now() - began,
      uids: [...new Set(found.occurrences.map((o) => o.uid))],
      occurrences: found.occurrences.length,
      unreadable: found.unreadable,
    };
  };

  it.each([
    ["endless ones by the second", 300, "RRULE:FREQ=SECONDLY"],
    ["ones too dense to walk", 100, DENSE],
  ])("reads the series after %s", { timeout: 60_000 }, (_, n, rule) => {
    const ics = calendar(...many(n, rule), ...weekly);
    const failures: Failures = new Map();
    for (const found of [run(ics, failures), run(ics, failures)]) {
      expect(found).toMatchObject({ uids: ["weekly"], unreadable: n });
      expect(found.ms).toBeLessThan(2500);
    }
  });

  it("does not walk again what failed", () => {
    const ics = calendar(...many(3, DENSE), ...weekly);
    const failures: Failures = new Map();
    const parse = vi.spyOn(ICAL, "parse");
    const parsed = (window = AUTUMN) => {
      parse.mockClear();
      const { ms, ...found } = run(ics, failures, window);
      return { ...found, texts: parse.mock.calls.length };
    };
    const first = parsed();
    // The rest of the calendar, and each of the four events.
    expect(first).toMatchObject({ uids: ["weekly"], texts: 5 });
    expect(parsed()).toEqual({ ...first, texts: 2 });
    // A later end can only take longer.
    const later = range("2026-10-01T00:00:00Z", "2027-01-01T00:00:00Z");
    expect(parsed(later).texts).toBe(2);
    parse.mockRestore();
  });

  it("tries a series again where it has less to walk", () => {
    const ics = event("DTSTART:20261007T120000Z", "RRULE:FREQ=MINUTELY");
    const year = range("2026-10-01T00:00:00Z", "2027-10-01T00:00:00Z");
    const day = range("2026-10-07T00:00:00Z", "2026-10-08T00:00:00Z");
    const failures: Failures = new Map();
    expect(run(ics, failures, year).unreadable).toBe(1);
    expect(run(ics, failures, day)).toMatchObject({
      occurrences: 720,
      unreadable: 0,
    });
  });

  it("keeps what a far window could not read in a near one", () => {
    const ics = calendar(
      ...Array.from({ length: 150 }, (_, i) =>
        one(`${i}`, "DTSTART:20200101T120000Z", "RRULE:FREQ=WEEKLY"),
      ).flat(),
    );
    const far = range("9000-01-01T00:00:00Z", "9000-02-01T00:00:00Z");
    const october = range("2026-10-01T00:00:00Z", "2026-11-01T00:00:00Z");
    const failures: Failures = new Map();
    for (let i = 0; i < 3; i++) {
      expect(run(ics, failures, far).ms).toBeLessThan(2500);
    }
    const found = run(ics, failures, october);
    expect(found.unreadable).toBe(0);
    expect(found.uids).toHaveLength(150);
  });

  it("goes on returning a long series among runaway ones", () => {
    const ics = calendar(
      ...one("long", "DTSTART:20261001T000000Z", "RRULE:FREQ=MINUTELY"),
      ...many(80, "RRULE:FREQ=SECONDLY"),
    );
    const window = range("2026-10-01T00:00:00Z", "2026-10-31T00:00:00Z");
    const failures: Failures = new Map();
    for (let i = 0; i < 3; i++) {
      expect(run(ics, failures, window)).toMatchObject({
        uids: ["long"],
        occurrences: 43_200,
        unreadable: 80,
      });
    }
  });

  it("builds no occurrences of a series it can't walk to the end", () => {
    const rule = `RRULE:FREQ=MINUTELY;BYSECOND=${list(60)}`;
    const ics = calendar(
      ...one("dense", "DTSTART;TZID=Europe/Paris:20261001T000000", rule),
      ...weekly,
    );
    const offsets = vi.spyOn(Intl.DateTimeFormat.prototype, "formatToParts");
    const found = run(ics, new Map());
    expect(found).toMatchObject({ uids: ["weekly"], unreadable: 1 });
    // The dense series would ask for hundreds of thousands.
    expect(offsets.mock.calls.length).toBeLessThan(100);
  });

  it("limits the work of many time zones that fail", () => {
    const zones = Array.from({ length: 15 }, (_, i) => i);
    const ics = calendar(
      ...zones.flatMap((i) => [
        "BEGIN:VTIMEZONE",
        `TZID:Synthetic ${i}`,
        "BEGIN:STANDARD",
        "DTSTART:00010101T000000",
        "TZOFFSETFROM:+0100",
        "TZOFFSETTO:+0100",
        ...Array(140).fill("RRULE:FREQ=YEARLY;BYMONTH=1;BYMONTHDAY=1"),
        "END:STANDARD",
        "END:VTIMEZONE",
      ]),
      ...zones.flatMap((i) =>
        one(`${i}`, `DTSTART;TZID=Synthetic ${i}:20261007T120000`),
      ),
      ...weekly,
    );
    const found = run(ics, new Map());
    expect(found).toMatchObject({ uids: ["weekly"], unreadable: 15 });
    expect(found.ms).toBeLessThan(2000);
  });

  it("walks a time zone that fails only once", () => {
    const rules = Array.from(
      { length: 140 },
      () => "RRULE:FREQ=YEARLY;BYMONTH=1;BYMONTHDAY=1",
    );
    const ics = calendar(
      "BEGIN:VTIMEZONE",
      "TZID:Synthetic",
      "BEGIN:STANDARD",
      "DTSTART:00010101T000000",
      "TZOFFSETFROM:+0100",
      "TZOFFSETTO:+0100",
      ...rules,
      "END:STANDARD",
      "END:VTIMEZONE",
      ...Array.from({ length: 15 }, (_, i) =>
        one(`${i}`, "DTSTART;TZID=Synthetic:20261007T120000"),
      ).flat(),
      // A series, so that it is read after them.
      ...weekly,
    );
    const failures: Failures = new Map();
    for (const found of [run(ics, failures), run(ics, failures)]) {
      expect(found).toMatchObject({ uids: ["weekly"], unreadable: 15 });
      expect(found.ms).toBeLessThan(2500);
    }
  });
});

describe("extent", () => {
  const extent = (ics: string, window = AUTUMN) =>
    expandIcs(ics, window, NEW_YORK).extent;
  const ms = (iso: string) => Date.parse(iso);
  const DAYS = 86_400_000;

  it("is exact for single events", () => {
    const ics = event("DTSTART:20261007T120000Z", "DTEND:20261009T120000Z");
    expect(extent(ics)).toEqual({
      start: ms("2026-10-07T12:00:00Z"),
      end: ms("2026-10-09T12:00:00Z"),
    });
  });

  it("has no end for a series without one", () => {
    const ics = event("DTSTART:20261007T120000Z", "RRULE:FREQ=DAILY");
    expect(extent(ics)?.end).toBe(Number.POSITIVE_INFINITY);
  });

  it("ends soon after UNTIL, or after the last of COUNT", () => {
    for (const rule of ["UNTIL=20261010T120000Z", "COUNT=4"]) {
      const ics = event("DTSTART:20261007T120000Z", `RRULE:FREQ=DAILY;${rule}`);
      const end = extent(ics)?.end ?? Number.NaN;
      expect(end).toBeGreaterThanOrEqual(ms("2026-10-10T12:00:00Z"));
      expect(end).toBeLessThan(ms("2026-10-10T12:00:00Z") + 7 * DAYS);
    }
  });

  it("has no end while COUNT reaches past the window", () => {
    const ics = event("DTSTART:20261007T120000Z", "RRULE:FREQ=DAILY;COUNT=400");
    expect(extent(ics)?.end).toBe(Number.POSITIVE_INFINITY);
  });

  it("is empty for a calendar without events", () => {
    const found = extent(calendar());
    expect(found && mayOverlap(found, AUTUMN)).toBe(false);
  });

  it("is missing when anything is unreadable", () => {
    expect(extent(event("DTSTART:garbage"))).toBeUndefined();
  });

  const weekly = "RRULE:FREQ=WEEKLY;COUNT=4";
  const texts: [string, string][] = [
    ...[
      "all-day-multi",
      "canceled",
      "dst",
      "feed",
      "floating",
      "moved",
      "no-vtimezone",
      "rdate",
      "split-series",
      "thisandfuture",
      "two-days-until",
      "weekly-exdate",
    ].map((name): [string, string] => [name, fixture(name)]),
    ["a long event", event("DTSTART:20260101T000000Z", "DURATION:P200D")],
    [
      "a long series",
      event("DTSTART:20260101T000000Z", "DURATION:P90D", weekly),
    ],
    [
      "an RDATE before DTSTART, and a long period",
      event(
        "DTSTART:20261007T120000Z",
        "RDATE:20250301T120000Z",
        "RDATE;VALUE=PERIOD:20261101T120000Z/P120D",
      ),
    ],
    [
      "a THISANDFUTURE shift back, and one far forward",
      calendar(
        ...vevent("DTSTART:20261007T120000Z", weekly),
        ...vevent(
          "RECURRENCE-ID;RANGE=THISANDFUTURE:20261014T120000Z",
          "DTSTART:20260501T120000Z",
          "DURATION:P40D",
        ),
        ...vevent(
          "RECURRENCE-ID;RANGE=THISANDFUTURE:20261021T120000Z",
          "DTSTART:20270601T120000Z",
        ),
      ),
    ],
    [
      "a moved override",
      calendar(
        ...vevent("DTSTART:20261007T120000Z", weekly),
        ...vevent("RECURRENCE-ID:20261014T120000Z", "DTSTART:20240101T120000Z"),
      ),
    ],
    [
      "all-day at the far side of the world",
      event("DTSTART;VALUE=DATE:20261007", "RRULE:FREQ=DAILY;UNTIL=20261012"),
    ],
  ];

  it.each(texts)("never rules out a window with occurrences: %s", (_, ics) => {
    const zones = ["Pacific/Kiritimati", "Pacific/Pago_Pago", NEW_YORK];
    for (const zone of zones) {
      const wide = range("2023-01-01T00:00:00Z", "2030-01-01T00:00:00Z");
      const early = range("2026-10-01T00:00:00Z", "2026-10-02T00:00:00Z");
      const found = [wide, early].map((w) => expandIcs(ics, w, zone).extent);
      for (const day of expandIcs(ics, wide, zone).occurrences.flatMap((o) => [
        o.startMs,
        Math.max(o.startMs, o.endMs - 1),
      ])) {
        const window = { start: new Date(day), end: new Date(day + 1) };
        for (const e of found) {
          expect(e && mayOverlap(e, window)).toBe(true);
        }
      }
    }
  });
});
