/**
 * Read-only iCloud CalDAV client. A failed or incomplete answer always throws
 * CalDavError, so it can't be mistaken for "no events".
 *
 * Never uses calendar-query (iCloud silently leaves events out) or C:expand (it
 * silently truncates). See ADR-0001 D7 and D8.
 */
import { type DAVResponse, davRequest, propfind, syncCollection } from "tsdav";
import {
  createGuardedFetch,
  GuardError,
  type GuardedFetchOptions,
} from "./guarded-fetch.js";

const SERVER_URL = "https://caldav.icloud.com/";
const MULTIGET_BATCH = 200;
/** tsdav's XML parser accepts a cut-off document, so look for the end tag. */
const COMPLETE_MULTISTATUS =
  /(<\/(?:[\w.-]+:)?multistatus\s*>|<(?:[\w.-]+:)?multistatus\b[^<>]*\/>)\s*$/;
const INVALID_SYNC_TOKEN = /<(?:[\w.-]+:)?valid-sync-token[\s/>]/;

/** Never holds credentials, account IDs, URLs or response bodies. */
export class CalDavError extends Error {
  override name = "CalDavError";

  constructor(
    message: string,
    /** HTTP or per-resource status; undefined if no response arrived. */
    readonly status?: number,
    /** From Retry-After, if the server sent one. */
    readonly retryAfterMs?: number,
    /** The server's error body named the valid-sync-token precondition. */
    readonly invalidSyncToken = false,
    /** `status` is the HTTP response's own, not that of an entry in a 207. */
    readonly fromHttp = false,
    /**
     * This client gave up on the request itself: the guard refused it, or its
     * URL can't be parsed. Says nothing about the network or the server.
     */
    readonly refused = false,
  ) {
    super(message);
  }
}

export interface CalendarInfo {
  /** URL path of the collection. */
  id: string;
  url: string;
  name: string;
  color: string | undefined;
  ctag: string | undefined;
  syncToken: string | undefined;
  kind: "calendar" | "subscription";
  /**
   * A subscription's webcal feed. SECRET: it can contain an access token. Never
   * log it, put it in an error, or send iCloud credentials to its host.
   */
  feedUrl: string | undefined;
}

export interface ResourceRef {
  /** URL path of the resource. */
  href: string;
  etag: string;
}

export interface Resource extends ResourceRef {
  ics: string;
}

export type SyncResult =
  | { tokenRejected: true }
  | {
      tokenRejected: false;
      changed: ResourceRef[];
      deleted: string[];
      token: string;
      /** The server held some changes back: call again with `token`. */
      truncated: boolean;
    };

export interface CalDavClientOptions extends GuardedFetchOptions {
  appleId: string;
  appPassword: string;
}

export type CalDavClient = ReturnType<typeof createCalDavClient>;

function retryAfterMs(value: string | null): number | undefined {
  if (value === null) return undefined;
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

/** A description of a transport failure that can't carry a URL or header. */
function describe(error: unknown): string {
  if (error instanceof GuardError) return error.message;
  if (!(error instanceof Error)) return "unknown error";
  const code = (error.cause as { code?: unknown } | undefined)?.code;
  return typeof code === "string" && /^[A-Z0-9_]+$/.test(code)
    ? `${error.name} ${code}`
    : error.name;
}

/** The one place where HTTP results are checked, before tsdav parses them. */
function requireMultistatus(send: typeof fetch): typeof fetch {
  return async (input, init) => {
    let res: Response;
    let body: string;
    try {
      res = await send(input, init);
      body = await res.text();
    } catch (e) {
      // No cause: the original error can quote URLs.
      throw new CalDavError(
        `CalDAV request failed: ${describe(e)}`,
        undefined,
        undefined,
        false,
        false,
        e instanceof GuardError,
      );
    }
    if (res.status !== 207) {
      throw new CalDavError(
        `CalDAV request failed: HTTP ${res.status}`,
        res.status,
        retryAfterMs(res.headers.get("retry-after")),
        INVALID_SYNC_TOKEN.test(body),
        true,
      );
    }
    if (!COMPLETE_MULTISTATUS.test(body)) {
      throw new CalDavError("CalDAV response is not a whole multistatus", 207);
    }
    return new Response(body, res);
  };
}

const incomplete = (what: string, status = 207) =>
  new CalDavError(`CalDAV response has ${what}`, status);

/** The text of a property, or undefined if it's absent or empty. */
function text(value: unknown): string | undefined {
  const inner =
    value && typeof value === "object"
      ? ((value as { _cdata?: unknown })._cdata ??
        (value as { _text?: unknown })._text)
      : value;
  return typeof inner === "string" && inner !== "" ? inner : undefined;
}

function resolve(href: string, base: string): URL {
  try {
    return new URL(href, base);
  } catch {
    throw new CalDavError(
      "Malformed CalDAV URL",
      undefined,
      undefined,
      false,
      false,
      true,
    );
  }
}

/** For comparing hrefs: servers vary in percent-encoding and trailing slash. */
function pathKey(href: string, base: string): string {
  const path = resolve(href, base).pathname.replace(/\/$/, "");
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

/**
 * The entries of a parsed multistatus. Throws if tsdav couldn't parse it, or if
 * any entry or property failed with something other than 404.
 */
function entries(
  responses: DAVResponse[],
  tolerate: (r: DAVResponse) => boolean = () => false,
) {
  const multistatus = responses[0]?.raw?.multistatus;
  if (!multistatus || responses.some((r) => !r.raw?.multistatus)) {
    throw incomplete("no readable multistatus");
  }
  // For an empty multistatus, tsdav makes up one entry without an href.
  const list = multistatus.response === undefined ? [] : responses;
  return {
    syncToken: text(multistatus.syncToken),
    list: list.map((r) => {
      const { href } = r;
      if (!href) throw incomplete("an entry without an href");
      if (!r.ok && r.status !== 404 && !tolerate(r)) {
        throw incomplete(`a failed entry: HTTP ${r.status}`, r.status);
      }
      const failed = r.propStats?.find((p) => !p.ok && p.status !== 404);
      if (failed) {
        throw incomplete(
          `a failed property: HTTP ${failed.status}`,
          failed.status,
        );
      }
      return { ...r, href };
    }),
  };
}

/**
 * A bare 404. tsdav also reports status 404 for an entry whose properties all
 * failed with 404, and that entry still exists.
 */
const isGone = (r: DAVResponse) => r.status === 404 && !r.propStats?.length;

function etagOf(r: DAVResponse): string {
  const etag = text(r.props?.getetag);
  if (!etag) throw incomplete("a resource without an etag");
  return etag;
}

function supportsEvents(componentSet: unknown): boolean {
  // RFC 4791 5.2.3: without the property, every component is supported.
  type Comp = { _attributes?: { name?: string } };
  const { comp } = (componentSet ?? {}) as { comp?: Comp | Comp[] };
  return !comp || [comp].flat().some((c) => c._attributes?.name === "VEVENT");
}

export function createCalDavClient({
  appleId,
  appPassword,
  ...guardOptions
}: CalDavClientOptions) {
  const davFetch = requireMultistatus(createGuardedFetch(guardOptions));
  // Built here because tsdav's helper writes the Apple ID to its debug log.
  const headers = {
    authorization: `Basic ${Buffer.from(`${appleId}:${appPassword}`).toString("base64")}`,
  };

  const find = (url: string, depth: "0" | "1", props: string[]) =>
    propfind({
      url,
      depth,
      props: Object.fromEntries(props.map((p) => [p, {}])),
      headers,
      fetch: davFetch,
    });

  /** Follows one href-valued property of a single resource. */
  async function follow(url: string, prop: string, key: string) {
    const [entry] = entries(await find(url, "0", [prop])).list;
    const href = text(entry?.props?.[key]?.href);
    if (!href) throw incomplete(`no ${prop}`);
    return resolve(href, url).href;
  }

  return {
    /** The URL of the calendar home. */
    async discover(): Promise<string> {
      const principal = await follow(
        SERVER_URL,
        "d:current-user-principal",
        "currentUserPrincipal",
      );
      return follow(principal, "c:calendar-home-set", "calendarHomeSet");
    },

    /** Event calendars and webcal subscriptions, whoever owns them. */
    async listCalendars(homeUrl: string): Promise<CalendarInfo[]> {
      const { list } = entries(
        await find(homeUrl, "1", [
          "d:displayname",
          "d:resourcetype",
          "d:sync-token",
          "c:supported-calendar-component-set",
          "cs:getctag",
          "cs:source",
          "ca:calendar-color",
        ]),
      );
      const home = pathKey(homeUrl, homeUrl);
      if (!list.some((r) => r.ok && pathKey(r.href, homeUrl) === home)) {
        throw incomplete("no entry for the calendar home");
      }
      return list.flatMap((r) => {
        if (isGone(r)) return [];
        const props = r.props ?? {};
        if (props.resourcetype === undefined) {
          throw incomplete("a collection without a resourcetype");
        }
        const types = Object(props.resourcetype) as object;
        const subscribed = "subscribed" in types;
        if (
          !(subscribed || "calendar" in types) ||
          !supportsEvents(props.supportedCalendarComponentSet)
        ) {
          return [];
        }
        const url = resolve(r.href, homeUrl);
        return [
          {
            id: url.pathname,
            url: url.href,
            name: text(props.displayname) ?? "",
            color: text(props.calendarColor),
            ctag: text(props.getctag),
            syncToken: text(props.syncToken),
            kind: subscribed ? "subscription" : "calendar",
            feedUrl: text(props.source?.href),
          } satisfies CalendarInfo,
        ];
      });
    },

    /** RFC 6578 sync-collection. Without a token, lists everything. */
    async syncChanges(
      url: string,
      token: string | undefined,
    ): Promise<SyncResult> {
      let responses: DAVResponse[];
      try {
        responses = await syncCollection({
          url,
          props: { "d:getetag": {} },
          syncLevel: 1,
          syncToken: token ?? "",
          headers,
          fetch: davFetch,
        });
      } catch (e) {
        if (
          token &&
          e instanceof CalDavError &&
          e.status === 403 &&
          e.invalidSyncToken
        ) {
          return { tokenRejected: true };
        }
        throw e;
      }

      const self = pathKey(url, url);
      const isSelf = (r: DAVResponse) => pathKey(r.href ?? "", url) === self;
      // A 507 for the collection itself means the list was cut short.
      const truncation = (r: DAVResponse) => r.status === 507 && isSelf(r);
      const { list, syncToken } = entries(responses, truncation);
      if (!syncToken) throw incomplete("no new sync token");

      const changed: ResourceRef[] = [];
      const deleted: string[] = [];
      for (const r of list) {
        // A changed collection also lists itself.
        if (isSelf(r)) {
          if (isGone(r)) throw incomplete("a collection that is gone", 404);
          continue;
        }
        const href = resolve(r.href, url).pathname;
        if (isGone(r)) deleted.push(href);
        else changed.push({ href, etag: etagOf(r) });
      }
      return {
        tokenRejected: false,
        changed,
        deleted,
        token: syncToken,
        truncated: list.some(truncation),
      };
    },

    /** Every resource in the collection, with its etag. */
    async listEtags(url: string): Promise<ResourceRef[]> {
      // resourcetype keeps the collection's own entry from being all-404.
      const { list } = entries(
        await find(url, "1", ["d:getetag", "d:resourcetype"]),
      );
      const self = pathKey(url, url);
      if (!list.some((r) => r.ok && pathKey(r.href, url) === self)) {
        throw incomplete("no entry for the collection");
      }
      return list
        .filter((r) => !isGone(r) && pathKey(r.href, url) !== self)
        .map((r) => ({
          href: resolve(r.href, url).pathname,
          etag: etagOf(r),
        }));
    },

    /** calendar-multiget. Every href comes back as a resource or as missing. */
    async fetchResources(
      url: string,
      hrefs: string[],
    ): Promise<{ resources: Resource[]; missing: string[] }> {
      const resources: Resource[] = [];
      const missing: string[] = [];
      for (let i = 0; i < hrefs.length; i += MULTIGET_BATCH) {
        const batch = hrefs.slice(i, i + MULTIGET_BATCH);
        // Not tsdav's calendarMultiGet: it throws on a 404 entry.
        const responses = await davRequest({
          url,
          init: {
            method: "REPORT",
            namespace: "c",
            headers: { ...headers, depth: "1" },
            body: {
              "calendar-multiget": {
                _attributes: {
                  "xmlns:d": "DAV:",
                  "xmlns:c": "urn:ietf:params:xml:ns:caldav",
                },
                "d:prop": { "d:getetag": {}, "c:calendar-data": {} },
                "d:href": batch,
              },
            },
          },
          fetch: davFetch,
        });
        const answers = new Map(
          entries(responses).list.map((r) => [pathKey(r.href, url), r]),
        );
        for (const href of batch) {
          const r = answers.get(pathKey(href, url));
          if (!r) throw incomplete("no answer for a requested resource");
          if (isGone(r)) {
            missing.push(href);
            continue;
          }
          const ics = text(r.props?.calendarData);
          if (!ics) throw incomplete("a resource without calendar data");
          resources.push({ href, etag: etagOf(r), ics });
        }
      }
      return { resources, missing };
    },
  };
}
