/**
 * S3: does iCloud serve the events of a subscribed (webcal) calendar?
 *
 *   op run --environment <ID> -- node spike/s3-subscription.ts "<calendar name>"
 *
 * Prints counts only. Event content stays in spike/out/.
 */
import { fileURLToPath } from "node:url";
import { calendarQuery, propfind } from "tsdav";
import { authHeaders, type Credentials, runStep } from "./lib/run.ts";
import { discover } from "./s0-discovery.ts";
import { listCollections } from "./s1-collections.ts";

const DAY_MS = 86_400_000;

interface EventResource {
  hasEtag: boolean;
  data: string | undefined;
}

/** 2026-01-01T00:00:00.000Z -> 20260101T000000Z */
const icalUtc = (d: Date) =>
  `${d.toISOString().slice(0, 19).replace(/[-:]/g, "")}Z`;

/**
 * False for the collection itself, which iCloud reports for subscriptions, and
 * for the entry without an href that tsdav makes from an empty multistatus.
 */
export const isMember = (href: string | undefined, url: string) =>
  Boolean(href) && new URL(href ?? "", url).pathname !== new URL(url).pathname;

/** Lists the resources in a collection without relying on calendar-query. */
export async function countMembers(
  url: string,
  creds: Credentials,
  send: typeof fetch,
): Promise<number> {
  const responses = await propfind({
    url,
    props: { "d:getetag": {} },
    depth: "1",
    headers: authHeaders(creds),
    fetch: send,
  });
  const failed = responses.find((r) => !r.ok);
  if (failed) throw new Error(`Listing members failed: ${failed.status}`);
  return responses.filter((r) => isMember(r.href, url)).length;
}

export async function queryEvents(
  url: string,
  creds: Credentials,
  send: typeof fetch,
  range?: { start: Date; end: Date },
  /** Ask the server to expand recurring events within the range. */
  expand = false,
): Promise<EventResource[]> {
  const bounds = range && {
    _attributes: { start: icalUtc(range.start), end: icalUtc(range.end) },
  };
  const timeRange = bounds && { "time-range": bounds };
  const responses = await calendarQuery({
    url,
    props: {
      "d:getetag": {},
      "c:calendar-data": expand && bounds ? { "c:expand": bounds } : {},
    },
    filters: {
      "comp-filter": {
        _attributes: { name: "VCALENDAR" },
        "comp-filter": { _attributes: { name: "VEVENT" }, ...timeRange },
      },
    },
    depth: "1",
    headers: authHeaders(creds),
    fetch: send,
  });
  const failed = responses.find((r) => !r.ok);
  if (failed) throw new Error(`calendar-query failed: ${failed.status}`);

  return responses
    .filter((r) => r.props && isMember(r.href, url))
    .map(({ props = {} }) => {
      const raw = props.calendarData;
      const data = raw?._cdata ?? raw?._text ?? raw;
      return {
        hasEtag: Boolean(props.getetag),
        data: typeof data === "string" ? data : undefined,
      };
    });
}

/** Counts only, so the result is safe to print. */
export function summarize(resources: EventResource[]) {
  const events = resources.flatMap(({ data = "" }) =>
    // Unfold continuation lines, then take each VEVENT.
    [
      ...data
        .replace(/\r?\n[ \t]/g, "")
        .matchAll(/BEGIN:VEVENT([\s\S]*?)END:VEVENT/g),
    ].map((m) => m[1] ?? ""),
  );
  return {
    resources: resources.length,
    withData: resources.filter((r) => r.data).length,
    withEtag: resources.filter((r) => r.hasEtag).length,
    events: events.length,
    allDay: events.filter((e) => /^DTSTART;[^:\n]*VALUE=DATE:/m.test(e)).length,
    recurring: events.filter((e) => /^RRULE/m.test(e)).length,
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const name = process.argv[2];
  await runStep("s3-subscription", async ({ creds, send, print }) => {
    if (!name) throw new Error("Usage: s3-subscription.ts <calendar name>");
    const { homeUrl } = await discover(creds, send);
    const collections = await listCollections(homeUrl, creds, send);
    const matches = collections.filter((c) => c.name === name);
    const [calendar] = matches;
    if (!calendar || matches.length > 1) {
      throw new Error(`${matches.length} calendars have that name; need 1`);
    }
    print(`types: ${calendar.types.join(", ")}`);

    print(`members: ${await countMembers(calendar.url, creds, send)}`);

    const all = await queryEvents(calendar.url, creds, send);
    print(`all events: ${JSON.stringify(summarize(all), null, 2)}`);

    const start = new Date();
    const end = new Date(start.getTime() + 90 * DAY_MS);
    const next = await queryEvents(calendar.url, creds, send, { start, end });
    print(`next 90 days: ${JSON.stringify(summarize(next), null, 2)}`);
  });
}
