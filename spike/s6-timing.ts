/**
 * S6: what do a full sync and a routine check cost, and does iCloud push back?
 *
 *   op run --environment <ID> -- node spike/s6-timing.ts
 *
 * Downloads every event calendar this account owns, once. Doesn't look for
 * iCloud's rate limit: the guard keeps to one request per second and stops at
 * the first 429. Calendars are numbered, not named.
 */
import { fileURLToPath } from "node:url";
import { calendarMultiGet } from "tsdav";
import { authHeaders, type Credentials, runStep } from "./lib/run.ts";
import { discover } from "./s0-discovery.ts";
import { listCollections } from "./s1-collections.ts";
import { queryEvents } from "./s3-subscription.ts";
import { readState, syncReport } from "./s4-sync.ts";

const ROUTINE_CHECKS = 5;
const BATCH = 200;

export function isOwnEventCalendar(c: {
  types: string[];
  components: string[];
  ownedByMe: boolean | undefined;
}): boolean {
  return (
    c.ownedByMe === true &&
    c.types.includes("calendar") &&
    c.components.includes("VEVENT")
  );
}

/** Fetches resources by address, and says which ones didn't come back. */
export async function fetchByHref(
  url: string,
  hrefs: string[],
  creds: Credentials,
  send: typeof fetch,
  batch = BATCH,
) {
  const data = new Map<string, string>();
  for (let i = 0; i < hrefs.length; i += batch) {
    const responses = await calendarMultiGet({
      url,
      props: { "d:getetag": {}, "c:calendar-data": {} },
      objectUrls: hrefs.slice(i, i + batch),
      depth: "1",
      headers: authHeaders(creds),
      fetch: send,
    });
    for (const { href, props } of responses) {
      const raw = props?.calendarData;
      const ics = raw?._cdata ?? raw?._text ?? raw;
      if (href && typeof ics === "string") data.set(href, ics);
    }
  }
  return {
    data: [...data.values()],
    missing: hrefs.filter((h) => !data.has(h)),
  };
}

export function summarizeTimes(ms: number[]): string {
  const sorted = [...ms].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  return `${ms.length} requests, median ${median} ms, max ${sorted.at(-1)} ms`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await runStep("s6-timing", async ({ creds, send, print }) => {
    const timed = async <T>(work: Promise<T>): Promise<[T, number]> => {
      const start = performance.now();
      const result = await work;
      return [result, Math.round(performance.now() - start)];
    };
    const { homeUrl } = await discover(creds, send);
    const calendars = (await listCollections(homeUrl, creds, send)).filter(
      isOwnEventCalendar,
    );
    print(`${calendars.length} event calendars`);

    // calendar-query silently leaves out some events, so a full sync lists
    // everything with sync-collection and then fetches it by address. The
    // guard's one-second spacing is part of this time.
    const [, fullMs] = await timed(
      (async () => {
        for (const [i, { url }] of calendars.entries()) {
          const { changed } = await syncReport(url, "", creds, send);
          const hrefs = Object.keys(changed);
          const { data, missing } = await fetchByHref(url, hrefs, creds, send);
          const bytes = data.reduce((n, d) => n + Buffer.byteLength(d), 0);
          print(
            `calendar ${i + 1}: ${hrefs.length} listed, ${data.length} fetched, ${missing.length} missing, ${Math.round(bytes / 1024)} KB`,
          );
        }
      })(),
    );
    print(`full sync, wall clock: ${(fullMs / 1000).toFixed(1)} s`);

    for (const [i, { url }] of calendars.entries()) {
      const { length } = await queryEvents(url, creds, send);
      print(`calendar ${i + 1}: calendar-query returns ${length}`);
    }

    for (const { url } of calendars) {
      const { token } = await readState(url, creds, send);
      if (!token) throw new Error("No sync-token returned");
      const { status, changed, deleted } = await syncReport(
        url,
        token,
        creds,
        send,
      );
      print(
        `incremental: status ${status}, ${Object.keys(changed).length + deleted.length} changes`,
      );
    }

    // One listing of the calendar home carries every calendar's ctag.
    for (let i = 0; i < ROUTINE_CHECKS; i++) {
      await listCollections(homeUrl, creds, send);
    }
  });
}
