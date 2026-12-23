import { describe, expect, it, vi } from "vitest";
import {
  fetchByHref,
  isOwnEventCalendar,
  summarizeTimes,
} from "./s6-timing.ts";

describe("isOwnEventCalendar", () => {
  it.each([
    [["collection", "calendar"], ["VEVENT"], true],
    [["collection", "calendar", "sharedOwner"], ["VEVENT"], true],
    [["collection", "calendar"], ["VTODO"], false],
    [["collection", "subscribed"], ["VEVENT"], false],
    [["collection", "scheduleInbox"], ["VEVENT"], false],
  ])("%j with %j is %s", (types, components, expected) => {
    expect(isOwnEventCalendar({ types, components, ownedByMe: true })).toBe(
      expected,
    );
  });

  it("leaves out calendars someone else owns", () => {
    expect(
      isOwnEventCalendar({
        types: ["collection", "calendar"],
        components: ["VEVENT"],
        ownedByMe: false,
      }),
    ).toBe(false);
  });
});

describe("summarizeTimes", () => {
  it("gives the count, median and maximum", () => {
    expect(summarizeTimes([300, 100, 200])).toBe(
      "3 requests, median 200 ms, max 300 ms",
    );
  });
});

describe("fetchByHref", () => {
  const CAL = "https://p42-caldav.icloud.com/1234567890/calendars/own/";
  const creds = { username: "someone@example.com", password: "abcd-efgh" };
  const hrefs = ["a", "b", "c"].map(
    (n) => `/1234567890/calendars/own/${n}.ics`,
  );
  const item = (href: string, data: string) =>
    `<response><href>${href}</href><propstat><prop><getetag>"1"</getetag><c:calendar-data>${data}</c:calendar-data></prop><status>HTTP/1.1 200 OK</status></propstat></response>`;
  /** Answers a multiget with the hrefs it asks for, except those in `lost`. */
  const server = (lost: string[] = []) =>
    vi.fn<typeof fetch>(async (_, init) => {
      const asked = hrefs.filter((h) => String(init?.body).includes(h));
      return new Response(
        `<?xml version="1.0"?><multistatus xmlns="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">${asked
          .filter((h) => !lost.includes(h))
          .map((h) => item(h, "BEGIN:VCALENDAR"))
          .join("")}</multistatus>`,
        { status: 207, headers: { "content-type": "application/xml" } },
      );
    });

  it("fetches everything in batches", async () => {
    const send = server();
    const result = await fetchByHref(CAL, hrefs, creds, send, 2);
    expect(send).toHaveBeenCalledTimes(2);
    expect(result.missing).toEqual([]);
    expect(result.data).toHaveLength(3);
  });

  it("names what the server left out", async () => {
    const [, lost = ""] = hrefs;
    const result = await fetchByHref(CAL, hrefs, creds, server([lost]), 2);
    expect(result.missing).toEqual([lost]);
  });
});
