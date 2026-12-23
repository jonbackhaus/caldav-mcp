/**
 * S1: which collections are in the calendar home, and with what properties?
 *
 *   op run --environment <ID> -- node spike/s1-collections.ts
 *
 * Prints calendar names, so keep the output local. Lists every collection with
 * a raw PROPFIND: tsdav's fetchCalendars drops anything that isn't a CalDAV
 * calendar, which could hide subscriptions.
 */
import { fileURLToPath } from "node:url";
import { propfind } from "tsdav";
import { authHeaders, type Credentials, runStep } from "./lib/run.ts";
import { discover } from "./s0-discovery.ts";

const PROPS = [
  "d:displayname",
  "d:resourcetype",
  "d:owner",
  "d:sync-token",
  "d:current-user-privilege-set",
  "d:supported-report-set",
  "c:supported-calendar-component-set",
  "c:calendar-timezone",
  "cs:getctag",
  "cs:source",
  "cs:shared-url",
  "cs:invite",
  "ca:calendar-color",
  "ca:calendar-order",
];

const asArray = <T>(v: T | T[] | undefined): T[] =>
  v === undefined ? [] : Array.isArray(v) ? v : [v];

const elementNames = (v: unknown): string[] =>
  v && typeof v === "object"
    ? Object.keys(v).filter((k) => !k.startsWith("_"))
    : [];

const accountId = (path: string | undefined) => path?.match(/\/(\d+)\//)?.[1];

export async function listCollections(
  homeUrl: string,
  creds: Credentials,
  send: typeof fetch,
) {
  const responses = await propfind({
    url: homeUrl,
    props: Object.fromEntries(PROPS.map((p) => [p, {}])),
    depth: "1",
    headers: authHeaders(creds),
    fetch: send,
  });
  const failed = responses.find((r) => !r.ok);
  if (failed) throw new Error(`Listing collections failed: ${failed.status}`);

  const homePath = new URL(homeUrl).pathname;
  return responses
    .filter((r) => new URL(r.href ?? "", homeUrl).pathname !== homePath)
    .map(({ href, props = {} }) => {
      const owner = accountId(props.owner?.href);
      return {
        url: new URL(href ?? "", homeUrl).href,
        name: String(props.displayname ?? "(none)"),
        types: elementNames(props.resourcetype),
        components: asArray(props.supportedCalendarComponentSet?.comp).map(
          (c) => String(c._attributes?.name),
        ),
        privileges: asArray(props.currentUserPrivilegeSet?.privilege).flatMap(
          elementNames,
        ),
        ownedByMe: owner ? owner === accountId(homePath) : undefined,
        hasCtag: elementPresent(props.getctag),
        hasSyncToken: elementPresent(props.syncToken),
        hasSource: elementPresent(props.source),
      };
    });
}

/** True for a property the server returned with content. */
function elementPresent(v: unknown): boolean {
  if (v && typeof v === "object") return elementNames(v).length > 0;
  return v !== undefined && v !== "";
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await runStep("s1-collections", async ({ creds, send, print }) => {
    const { homeUrl } = await discover(creds, send);
    const collections = await listCollections(homeUrl, creds, send);
    print(`${collections.length} collections`);
    for (const { url: _, ...c } of collections) print(JSON.stringify(c));
  });
}
