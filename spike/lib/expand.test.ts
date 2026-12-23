import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { expandIcs, listInstances } from "./expand.ts";

const fixture = (name: string) =>
  readFileSync(new URL(`../fixtures/${name}.ics`, import.meta.url), "utf8");
const range = (start: string, end: string) => ({
  start: new Date(start),
  end: new Date(end),
});
const AUTUMN = range("2026-10-01T00:00:00Z", "2026-12-01T00:00:00Z");
const starts = (name: string, window = AUTUMN) =>
  expandIcs(fixture(name), window).map((o) => o.start);

describe("expandIcs", () => {
  it("leaves out an EXDATE and keeps local time across the DST change", () => {
    // 18:00 New York is 22:00Z in October and 23:00Z after November 1.
    expect(starts("weekly-exdate")).toEqual([
      "2026-10-19T22:00:00.000Z",
      "2026-11-02T23:00:00.000Z",
      "2026-11-09T23:00:00.000Z",
    ]);
  });

  it("reports a moved instance at its new time, once", () => {
    const list = expandIcs(fixture("moved"), AUTUMN);
    expect(list.map((o) => o.start)).toEqual([
      "2026-10-19T22:00:00.000Z",
      "2026-10-28T21:00:00.000Z",
      "2026-11-02T23:00:00.000Z",
    ]);
    expect(list[1]).toMatchObject({
      recurrenceId: "2026-10-26T22:00:00.000Z",
      moved: true,
    });
  });

  it("uses the new time to decide whether a moved instance is in the window", () => {
    const oldDay = range("2026-10-26T04:00:00Z", "2026-10-27T04:00:00Z");
    const newDay = range("2026-10-28T04:00:00Z", "2026-10-29T04:00:00Z");
    expect(starts("moved", oldDay)).toEqual([]);
    expect(starts("moved", newDay)).toEqual(["2026-10-28T21:00:00.000Z"]);
  });

  it("keeps a canceled instance and marks it", () => {
    const list = expandIcs(fixture("canceled"), AUTUMN);
    expect(list.map((o) => o.status)).toEqual([
      "CONFIRMED",
      "CANCELLED",
      "CONFIRMED",
    ]);
    expect(list[1]?.moved).toBe(false);
  });

  it("handles several weekdays and UNTIL", () => {
    expect(starts("two-days-until")).toEqual([
      "2026-10-20T22:30:00.000Z",
      "2026-10-23T22:30:00.000Z",
      "2026-10-27T22:30:00.000Z",
      "2026-10-30T22:30:00.000Z",
    ]);
  });

  it("gives all-day events as dates with an exclusive end", () => {
    expect(expandIcs(fixture("all-day-multi"), AUTUMN)).toMatchObject([
      { allDay: true, start: "2026-10-30", end: "2026-11-02" },
    ]);
  });

  it("includes an event already in progress when the window opens", () => {
    const during = range("2026-10-19T22:30:00Z", "2026-10-19T22:45:00Z");
    expect(starts("weekly-exdate", during)).toHaveLength(1);
  });
});

describe("time zones", () => {
  const event = (...lines: string[]) =>
    [
      "BEGIN:VCALENDAR",
      "BEGIN:VEVENT",
      "UID:zone@example.com",
      ...lines,
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");

  it("looks up a TZID by name when its VTIMEZONE is missing", () => {
    const [o] = listInstances(
      event(
        "DTSTART;TZID=America/Phoenix:20261107T151400",
        "DTEND;TZID=America/New_York:20261107T220500",
      ),
    );
    expect(o?.start).toBe("2026-11-07T22:14:00.000Z");
    expect(o?.end).toBe("2026-11-08T03:05:00.000Z");
  });

  it("understands Apple's GMT-0400 style names", () => {
    const [o] = listInstances(
      event("DTSTART;TZID=GMT-0400:20260107T120000", "DURATION:PT1H"),
    );
    expect(o?.start).toBe("2026-01-07T16:00:00.000Z");
    expect(o?.end).toBe("2026-01-07T17:00:00.000Z");
  });

  it("reads floating times in the reference zone, not the machine's", () => {
    const [o] = listInstances(
      event("DTSTART:20260707T120000", "DTEND:20260707T130000"),
    );
    expect(o?.start).toBe("2026-07-07T16:00:00.000Z");
  });

  it("places all-day events in the reference zone at both window edges", () => {
    const ics = fixture("all-day-multi");
    // October 30 to November 1, New York time: 04:00Z on the 30th to 05:00Z on the 2nd.
    const hit = (start: string, end: string) =>
      expandIcs(ics, range(start, end)).length;
    expect(hit("2026-10-29T04:00:00Z", "2026-10-30T04:00:00Z")).toBe(0);
    expect(hit("2026-10-29T04:00:00Z", "2026-10-30T04:01:00Z")).toBe(1);
    expect(hit("2026-11-02T04:59:00Z", "2026-11-03T05:00:00Z")).toBe(1);
    expect(hit("2026-11-02T05:00:00Z", "2026-11-03T05:00:00Z")).toBe(0);
  });
});

describe("listInstances", () => {
  it("reads every VEVENT as is, as in a server-expanded response", () => {
    expect(listInstances(fixture("moved"))).toHaveLength(2);
  });
});
