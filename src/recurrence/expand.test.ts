import { readFileSync } from "node:fs";
import ICAL from "ical.js";
import { describe, expect, it } from "vitest";
import { ExpandError, expandIcs } from "./expand.js";

const NEW_YORK = "America/New_York";
const fixture = (name: string) =>
  readFileSync(new URL(`./fixtures/${name}.ics`, import.meta.url), "utf8");
const range = (start: string, end: string) => ({
  start: new Date(start),
  end: new Date(end),
});
const AUTUMN = range("2026-10-01T00:00:00Z", "2026-12-01T00:00:00Z");
const expand = (ics: string, window = AUTUMN, zone = NEW_YORK) =>
  expandIcs(ics, window, zone).sort((a, b) => a.startMs - b.startMs);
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
  const failure = (ics: string): unknown => {
    try {
      expand(ics);
    } catch (error) {
      return error;
    }
    return undefined;
  };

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
  ])("throws a typed error without content for %s", (_, ics) => {
    const error = failure(ics);
    expect(error).toBeInstanceOf(ExpandError);
    expect((error as ExpandError).cause).toBeUndefined();
    expect(String((error as ExpandError).stack)).not.toContain(SECRET);
  });

  it.each([
    "FREQ=DAILY;BYMONTH=2;BYMONTHDAY=30",
    "FREQ=SECONDLY;BYMONTH=2;BYMONTHDAY=30",
    "FREQ=DAILY;INTERVAL=2000000000",
  ])("gives up on %s instead of hanging", { timeout: 20_000 }, (rule) => {
    const ics = event("DTSTART:20261007T120000Z", `RRULE:${rule}`);
    expect(failure(ics)).toBeInstanceOf(ExpandError);
  });

  it("returns only the first instance of a yearly rule that never matches", () => {
    const ics = event(
      "DTSTART:20261007T120000Z",
      "RRULE:FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=30",
    );
    expect(expand(ics)).toHaveLength(1);
  });
});
