import { describe, expect, it, vi } from "vitest";
import { countMembers, queryEvents, summarize } from "./s3-subscription.ts";

const URL_SUB = "https://p42-caldav.icloud.com/1234567890/calendars/sub/";
const creds = { username: "someone@example.com", password: "abcd-efgh-ijkl" };

const ics = (...lines: string[]) =>
  [
    "BEGIN:VCALENDAR",
    "BEGIN:VEVENT",
    ...lines,
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");

const allDay = ics(
  "UID:a@example.com",
  "SUMMARY:Synthetic dinner",
  "DTSTAMP:20260102T030405Z",
  "DTSTART;VALUE=DATE:20260110",
);
const timed = ics(
  "UID:b@example.com",
  "DTSTAMP:20260103T030405Z",
  "DTSTART;TZID=America/New_",
  " York:20260301T180000",
  "RRULE:FREQ=WEEKLY",
);

const multistatus = (items: [string, string][]) =>
  new Response(
    `<?xml version="1.0"?><multistatus xmlns="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">${items
      .map(
        ([href, data]) =>
          `<response><href>${href}</href><propstat><prop><getetag>"1"</getetag><c:calendar-data><![CDATA[${data}]]></c:calendar-data></prop><status>HTTP/1.1 200 OK</status></propstat></response>`,
      )
      .join("")}</multistatus>`,
    { status: 207, headers: { "content-type": "application/xml" } },
  );

describe("queryEvents", () => {
  it("returns the calendar data from one REPORT", async () => {
    const send = vi.fn<typeof fetch>(async () =>
      multistatus([
        ["/x/a.ics", allDay],
        ["/x/b.ics", timed],
      ]),
    );
    const events = await queryEvents(URL_SUB, creds, send);
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ hasEtag: true });
    expect(events[0]?.data).toContain("UID:a@example.com");
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]?.[1]?.method).toBe("REPORT");
    expect(String(send.mock.calls[0]?.[1]?.body)).not.toContain("time-range");
  });

  it("sends a time range when given one", async () => {
    const send = vi.fn<typeof fetch>(async () => multistatus([]));
    const events = await queryEvents(URL_SUB, creds, send, {
      start: new Date("2026-01-01T00:00:00Z"),
      end: new Date("2026-04-01T00:00:00Z"),
    });
    expect(events).toEqual([]);
    const body = String(send.mock.calls[0]?.[1]?.body);
    expect(body).toMatch(/time-range[^>]*start="20260101T000000Z"/);
    expect(body).toMatch(/time-range[^>]*end="20260401T000000Z"/);
  });

  it("asks for server-side expansion only when told to", async () => {
    const send = vi.fn<typeof fetch>(async () => multistatus([]));
    const window = {
      start: new Date("2026-01-01T00:00:00Z"),
      end: new Date("2026-04-01T00:00:00Z"),
    };
    await queryEvents(URL_SUB, creds, send, window);
    await queryEvents(URL_SUB, creds, send, window, true);
    const bodies = send.mock.calls.map((c) => String(c[1]?.body));
    expect(bodies[0]).not.toContain("expand");
    expect(bodies[1]).toMatch(/c:expand[^>]*start="20260101T000000Z"/);
  });

  it("fails when the report is refused", async () => {
    await expect(
      queryEvents(
        URL_SUB,
        creds,
        async () => new Response("", { status: 403 }),
      ),
    ).rejects.toThrow(/403/);
  });
});

const SELF = new URL(URL_SUB).pathname;

describe("the collection's own entry", () => {
  it("is not counted as an event", async () => {
    const send = async () => multistatus([[SELF, ""]]);
    expect(await queryEvents(URL_SUB, creds, send)).toEqual([]);
  });

  it("is not counted as a member", async () => {
    const send = async () =>
      multistatus([
        [SELF, ""],
        [`${SELF}a.ics`, allDay],
      ]);
    expect(await countMembers(URL_SUB, creds, send)).toBe(1);
  });
});

describe("summarize", () => {
  it("gives counts without event content", () => {
    const summary = summarize([
      { hasEtag: true, data: allDay },
      { hasEtag: true, data: timed },
    ]);
    expect(summary).toEqual({
      resources: 2,
      withData: 2,
      withEtag: 2,
      events: 2,
      allDay: 1,
      recurring: 1,
    });
    expect(JSON.stringify(summary)).not.toContain("Synthetic");
  });

  it("handles an empty calendar", () => {
    expect(summarize([])).toMatchObject({
      resources: 0,
      events: 0,
    });
  });
});
