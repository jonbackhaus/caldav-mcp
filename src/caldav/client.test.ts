import { describe, expect, it, vi } from "vitest";
import {
  type CalDavClient,
  CalDavError,
  createCalDavClient,
} from "./client.js";

const ACCOUNT = "1234567890";
const HOME = `https://p42-caldav.icloud.com/${ACCOUNT}/calendars/`;
const CAL = `${HOME}own/`;
const SELF = new URL(CAL).pathname;
const APPLE_ID = "someone@example.com";
const PASSWORD = "abcd-efgh-ijkl-mnop";

const xml = (inner: string, headers: Record<string, string> = {}) =>
  new Response(
    `<?xml version="1.0"?><multistatus xmlns="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:cs="http://calendarserver.org/ns/" xmlns:ca="http://apple.com/ns/ical/">${inner}</multistatus>`,
    {
      status: 207,
      headers: { "content-type": "application/xml", ...headers },
    },
  );
const propstat = (prop: string, status = "200 OK") =>
  `<propstat><prop>${prop}</prop><status>HTTP/1.1 ${status}</status></propstat>`;
const item = (href: string, ...propstats: string[]) =>
  `<response><href>${href}</href>${propstats.join("")}</response>`;
const bare = (href: string, status: string) =>
  `<response><href>${href}</href><status>HTTP/1.1 ${status}</status></response>`;
const etag = (v: string) => propstat(`<getetag>${v}</getetag>`);
const resource = (href: string, v: string, ics: string) =>
  item(
    href,
    propstat(
      `<getetag>${v}</getetag><c:calendar-data><![CDATA[${ics}]]></c:calendar-data>`,
    ),
  );
const self = item(SELF, propstat("<resourcetype><collection/></resourcetype>"));

/** A client whose server gives these answers in order. */
function setup(...answers: (Response | Error)[]) {
  const send = vi.fn<typeof fetch>(async () => {
    const next = answers.shift();
    if (!next) throw new Error("unexpected request");
    if (next instanceof Error) throw next;
    return next;
  });
  const client = createCalDavClient({
    appleId: APPLE_ID,
    appPassword: PASSWORD,
    fetch: send,
    minIntervalMs: 0,
  });
  const request = (i: number) => {
    const [url, init] = send.mock.calls[i] ?? [];
    return {
      url: String(url),
      method: init?.method,
      headers: new Headers(init?.headers),
      body: String(init?.body),
    };
  };
  return { client, send, request };
}

const failure = async (work: Promise<unknown>): Promise<CalDavError> => {
  const error = await work.then(
    () => {
      throw new Error("expected a failure");
    },
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(CalDavError);
  return error as CalDavError;
};

/** Everything a logger could print about an error. */
const dump = (e: Error) =>
  `${e.message}\n${e.stack}\n${String(e.cause)}\n${JSON.stringify(e)}`;

const principal = () =>
  xml(
    item(
      "/",
      propstat(
        `<current-user-principal><href>/${ACCOUNT}/principal/</href></current-user-principal>`,
      ),
    ),
  );
const homeSet = () =>
  xml(
    item(
      `/${ACCOUNT}/principal/`,
      propstat(
        `<c:calendar-home-set><href>https://p42-caldav.icloud.com:443/${ACCOUNT}/calendars/</href></c:calendar-home-set>`,
      ),
    ),
  );

describe("discover", () => {
  it("resolves the calendar home with two PROPFINDs from the root", async () => {
    const { client, send, request } = setup(principal(), homeSet());
    expect(await client.discover()).toBe(HOME);
    expect(send).toHaveBeenCalledTimes(2);
    expect(request(0)).toMatchObject({
      url: "https://caldav.icloud.com/",
      method: "PROPFIND",
    });
    expect(request(1).url).toBe(
      `https://caldav.icloud.com/${ACCOUNT}/principal/`,
    );
    expect(request(0).headers.get("depth")).toBe("0");
    expect(request(0).headers.get("authorization")).toBe(
      `Basic ${btoa(`${APPLE_ID}:${PASSWORD}`)}`,
    );
  });

  it.each([401, 429, 503])("stops after one request on %i", async (status) => {
    const { client, send } = setup(new Response("", { status }));
    expect((await failure(client.discover())).status).toBe(status);
    expect(send).toHaveBeenCalledOnce();
  });

  it("fails without a principal", async () => {
    const { client } = setup(
      xml(item("/", propstat("<current-user-principal/>", "404 Not Found"))),
    );
    await failure(client.discover());
  });

  it("fails without a calendar home", async () => {
    const { client } = setup(principal(), xml(""));
    await failure(client.discover());
  });
});

const collection = (
  path: string,
  types: string,
  components: string[],
  extra = "",
) =>
  item(
    `/${ACCOUNT}/calendars/${path}`,
    propstat(
      `<resourcetype><collection/>${types}</resourcetype>${
        components.length
          ? `<c:supported-calendar-component-set>${components.map((c) => `<c:comp name="${c}"/>`).join("")}</c:supported-calendar-component-set>`
          : ""
      }${extra}`,
    ),
  );

const listing = () =>
  xml(
    [
      collection("", "", []),
      collection(
        "own/",
        "<c:calendar/>",
        ["VEVENT"],
        "<displayname>Own</displayname><ca:calendar-color>#FF0000FF</ca:calendar-color><cs:getctag>c1</cs:getctag><sync-token>t1</sync-token>",
      ),
      collection(
        "shared/",
        "<c:calendar/><cs:shared/>",
        ["VEVENT", "VTODO"],
        "<displayname>Shared</displayname><owner><href>/9876543210/principal/</href></owner>",
      ),
      collection(
        "sub/",
        "<cs:subscribed/>",
        ["VEVENT"],
        "<displayname>Sub</displayname><cs:source><href>https://feed.example/private-token.ics</href></cs:source>",
      ),
      collection("tasks/", "<c:calendar/>", ["VTODO"]),
      collection("inbox/", "<c:schedule-inbox/>", ["VEVENT"]),
      collection("outbox/", "<c:schedule-outbox/>", ["VEVENT"]),
      collection("notification/", "<cs:notification/>", []),
    ].join(""),
  );

describe("listCalendars", () => {
  it("keeps event calendars and subscriptions from one PROPFIND", async () => {
    const { client, send, request } = setup(listing());
    const list = await client.listCalendars(HOME);
    expect(send).toHaveBeenCalledOnce();
    expect(request(0).method).toBe("PROPFIND");
    expect(request(0).headers.get("depth")).toBe("1");
    expect(list).toEqual([
      {
        id: `/${ACCOUNT}/calendars/own/`,
        url: CAL,
        name: "Own",
        color: "#FF0000FF",
        ctag: "c1",
        syncToken: "t1",
        kind: "calendar",
        feedUrl: undefined,
      },
      expect.objectContaining({ name: "Shared", kind: "calendar" }),
      expect.objectContaining({
        name: "Sub",
        kind: "subscription",
        feedUrl: "https://feed.example/private-token.ics",
      }),
    ]);
  });

  it("skips a collection that is gone", async () => {
    const { client } = setup(
      xml(
        collection("", "", []) +
          bare(`/${ACCOUNT}/calendars/own/`, "404 Not Found"),
      ),
    );
    expect(await client.listCalendars(HOME)).toEqual([]);
  });

  it("takes a missing component set to mean every component", async () => {
    const { client } = setup(
      xml(collection("", "", []) + collection("any/", "<c:calendar/>", [])),
    );
    expect(await client.listCalendars(HOME)).toHaveLength(1);
  });

  it.each([
    ["nothing, not even the home", ""],
    [
      "a refused collection",
      collection("", "", []) +
        bare(`/${ACCOUNT}/calendars/own/`, "403 Forbidden"),
    ],
    [
      "a refused property",
      collection("", "", []) +
        item(
          `/${ACCOUNT}/calendars/own/`,
          propstat("<resourcetype><c:calendar/></resourcetype>"),
          propstat("<c:supported-calendar-component-set/>", "403 Forbidden"),
        ),
    ],
    [
      "a collection of unknown type",
      collection("", "", []) +
        item(
          `/${ACCOUNT}/calendars/own/`,
          propstat("<displayname>x</displayname>"),
        ),
    ],
    [
      "a collection whose properties are all 404",
      collection("", "", []) +
        item(
          `/${ACCOUNT}/calendars/own/`,
          propstat("<resourcetype/><displayname/>", "404 Not Found"),
        ),
    ],
  ])("fails on %s", async (_, inner) => {
    const { client } = setup(xml(inner));
    await failure(client.listCalendars(HOME));
  });
});

describe("syncChanges", () => {
  it("separates changed from deleted and returns the new token", async () => {
    const { client, request } = setup(
      xml(
        `${item(SELF, etag("self"))}${item(`${SELF}a.ics`, etag('"2"'))}${bare(`${SELF}b.ics`, "404 Not Found")}<sync-token>t2</sync-token>`,
      ),
    );
    expect(await client.syncChanges(CAL, "t1")).toEqual({
      tokenRejected: false,
      changed: [{ href: `${SELF}a.ics`, etag: '"2"' }],
      deleted: [`${SELF}b.ics`],
      token: "t2",
      truncated: false,
    });
    expect(request(0).method).toBe("REPORT");
    expect(request(0).body).toMatch(/sync-token>t1</);
  });

  it("asks for everything when there is no token", async () => {
    const { client, request } = setup(xml("<sync-token>t1</sync-token>"));
    expect(await client.syncChanges(CAL, undefined)).toMatchObject({
      changed: [],
      deleted: [],
      token: "t1",
    });
    expect(request(0).body).toMatch(/sync-token\s*\/>|sync-token><\//);
  });

  it("fails when the collection itself is gone", async () => {
    const { client } = setup(
      xml(`${bare(SELF, "404 Not Found")}<sync-token>t2</sync-token>`),
    );
    expect((await failure(client.syncChanges(CAL, "t1"))).status).toBe(404);
  });

  it("allows a collection that has no etag", async () => {
    const { client } = setup(
      xml(
        `${item(SELF, propstat("<getetag/>", "404 Not Found"))}<sync-token>t2</sync-token>`,
      ),
    );
    expect(await client.syncChanges(CAL, "t1")).toMatchObject({
      changed: [],
      deleted: [],
    });
  });

  it("reports truncation", async () => {
    const { client } = setup(
      xml(
        `${item(`${SELF}a.ics`, etag("1"))}${bare(SELF, "507 Insufficient Storage")}<sync-token>t2</sync-token>`,
      ),
    );
    expect(await client.syncChanges(CAL, "t1")).toMatchObject({
      changed: [{ href: `${SELF}a.ics`, etag: "1" }],
      token: "t2",
      truncated: true,
    });
  });

  const rejected = () =>
    new Response('<d:error xmlns:d="DAV:"><d:valid-sync-token/></d:error>', {
      status: 403,
      headers: { "content-type": "application/xml" },
    });

  it("reports a rejected token as a result", async () => {
    const { client } = setup(rejected());
    expect(await client.syncChanges(CAL, "old")).toEqual({
      tokenRejected: true,
    });
  });

  it("throws on that answer when no token was sent", async () => {
    const { client } = setup(rejected());
    expect((await failure(client.syncChanges(CAL, undefined))).status).toBe(
      403,
    );
  });

  it("throws on any other 403", async () => {
    const { client } = setup(new Response("", { status: 403 }));
    expect((await failure(client.syncChanges(CAL, "t1"))).status).toBe(403);
  });

  it("gives the rejected-token answer to no other call", async () => {
    const { client } = setup(rejected());
    expect((await failure(client.listEtags(CAL))).status).toBe(403);
  });

  it.each([
    ["no new token", item(`${SELF}a.ics`, etag("1"))],
    ["an empty token", "<sync-token/>"],
    [
      "a member without an etag",
      `${item(`${SELF}a.ics`, propstat("<getetag/>", "404 Not Found"))}<sync-token>t2</sync-token>`,
    ],
    [
      "a member error",
      `${bare(`${SELF}a.ics`, "500 Internal Server Error")}<sync-token>t2</sync-token>`,
    ],
    [
      "a 507 for a member",
      `${bare(`${SELF}a.ics`, "507 Insufficient Storage")}<sync-token>t2</sync-token>`,
    ],
    [
      "a response without an href",
      "<response><status>HTTP/1.1 200 OK</status></response><sync-token>t2</sync-token>",
    ],
  ])("fails on %s", async (_, inner) => {
    const { client } = setup(xml(inner));
    await failure(client.syncChanges(CAL, "t1"));
  });
});

describe("listEtags", () => {
  it("lists members without the collection itself", async () => {
    const { client, request } = setup(
      xml(
        `${self}${item(`${SELF}a.ics`, etag('"1"'))}${item(`${CAL}b.ics`, etag('"2"'))}`,
      ),
    );
    expect(await client.listEtags(CAL)).toEqual([
      { href: `${SELF}a.ics`, etag: '"1"' },
      { href: `${SELF}b.ics`, etag: '"2"' },
    ]);
    expect(request(0).headers.get("depth")).toBe("1");
  });

  it("skips a member that is gone", async () => {
    const { client } = setup(xml(self + bare(`${SELF}a.ics`, "404 Not Found")));
    expect(await client.listEtags(CAL)).toEqual([]);
  });

  it("returns nothing for an empty calendar", async () => {
    const { client } = setup(xml(self));
    expect(await client.listEtags(CAL)).toEqual([]);
  });

  it.each([
    ["an empty multistatus", ""],
    [
      "a member without an etag",
      self +
        item(
          `${SELF}a.ics`,
          propstat("<resourcetype/>"),
          propstat("<getetag/>", "404 Not Found"),
        ),
    ],
    [
      "a member whose properties are all 404",
      self +
        item(`${SELF}a.ics`, etag("1")) +
        item(
          `${SELF}b.ics`,
          propstat("<getetag/><resourcetype/>", "404 Not Found"),
        ),
    ],
    ["a member error", self + bare(`${SELF}a.ics`, "503 Unavailable")],
    ["a refused collection", bare(SELF, "403 Forbidden")],
  ])("fails on %s", async (_, inner) => {
    const { client } = setup(xml(inner));
    await failure(client.listEtags(CAL));
  });
});

describe("fetchResources", () => {
  const href = (n: number) => `${SELF}${n}.ics`;

  it("returns each resource with its own etag", async () => {
    const { client, request } = setup(
      xml(
        resource(href(2), '"b"', "BEGIN:VCALENDAR\nUID:2") +
          resource(href(1), '"a"', "BEGIN:VCALENDAR\nUID:1"),
      ),
    );
    expect(await client.fetchResources(CAL, [href(1), href(2)])).toEqual({
      resources: [
        { href: href(1), etag: '"a"', ics: "BEGIN:VCALENDAR\nUID:1" },
        { href: href(2), etag: '"b"', ics: "BEGIN:VCALENDAR\nUID:2" },
      ],
      missing: [],
    });
    expect(request(0).method).toBe("REPORT");
    expect(request(0).body).toContain("calendar-multiget");
    expect(request(0).body).not.toMatch(/calendar-query|expand/);
  });

  it("reports a 404 as missing", async () => {
    const { client } = setup(
      xml(resource(href(1), "1", "x") + bare(href(2), "404 Not Found")),
    );
    expect(await client.fetchResources(CAL, [href(1), href(2)])).toMatchObject({
      resources: [{ href: href(1) }],
      missing: [href(2)],
    });
  });

  it("matches an href the server encodes differently", async () => {
    const asked = `${SELF}a@example.com.ics`;
    const { client } = setup(
      xml(resource(`${SELF}a%40example.com.ics`, "1", "x")),
    );
    const { resources } = await client.fetchResources(CAL, [asked]);
    expect(resources).toEqual([{ href: asked, etag: "1", ics: "x" }]);
  });

  it("asks in batches of 200", async () => {
    const hrefs = Array.from({ length: 201 }, (_, i) => href(i));
    const answer = (some: string[]) =>
      xml(some.map((h) => resource(h, "1", "x")).join(""));
    const { client, send, request } = setup(
      answer(hrefs.slice(0, 200)),
      answer(hrefs.slice(200)),
    );
    const result = await client.fetchResources(CAL, hrefs);
    expect(send).toHaveBeenCalledTimes(2);
    expect(result.resources).toHaveLength(201);
    expect(request(1).body).toContain(href(200));
    expect(request(1).body).not.toContain(href(199));
  });

  it("makes no request for no hrefs", async () => {
    const { client, send } = setup();
    expect(await client.fetchResources(CAL, [])).toEqual({
      resources: [],
      missing: [],
    });
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    ["no answer for an href", ""],
    [
      "no etag",
      item(href(1), propstat("<c:calendar-data>x</c:calendar-data>")),
    ],
    ["no calendar data", item(href(1), etag("1"))],
    [
      "only 404 properties",
      item(href(1), propstat("<getetag/><c:calendar-data/>", "404 Not Found")),
    ],
    [
      "refused calendar data",
      item(href(1), etag("1"), propstat("<c:calendar-data/>", "403 Forbidden")),
    ],
    ["a resource error", bare(href(1), "500 Internal Server Error")],
  ])("fails on %s", async (_, inner) => {
    const { client } = setup(xml(inner));
    await failure(client.fetchResources(CAL, [href(1)]));
  });
});

describe("failures", () => {
  const calls = {
    discover: (c: CalDavClient) => c.discover(),
    listCalendars: (c: CalDavClient) => c.listCalendars(HOME),
    syncChanges: (c: CalDavClient) => c.syncChanges(CAL, "t"),
    listEtags: (c: CalDavClient) => c.listEtags(CAL),
    fetchResources: (c: CalDavClient) =>
      c.fetchResources(CAL, [`${SELF}a.ics`]),
  };

  const ok = `<multistatus xmlns="DAV:">${self}<sync-token>t</sync-token>`;
  const answers: [string, () => Response][] = [
    ["a 200", () => new Response("<html/>")],
    ["a 401", () => new Response("", { status: 401 })],
    ["a 404", () => new Response("", { status: 404 })],
    ["a 500", () => new Response("", { status: 500 })],
    ["an empty body", () => new Response(null, { status: 207 })],
    [
      "a truncated body",
      () =>
        new Response(`${ok}<response><href>${SELF}a`, {
          status: 207,
          headers: { "content-type": "text/xml" },
        }),
    ],
    [
      "malformed XML",
      () =>
        new Response("<a><b></a></multistatus>", {
          status: 207,
          headers: { "content-type": "text/xml" },
        }),
    ],
    [
      "a body that is not XML",
      () =>
        new Response(`${ok}</multistatus>`, {
          status: 207,
          headers: { "content-type": "text/plain" },
        }),
    ],
  ];

  for (const [name, call] of Object.entries(calls)) {
    it.each(answers)(`${name} throws on %s`, async (_, answer) => {
      const { client } = setup(answer());
      await failure(call(client));
    });
  }

  it.each([
    ["120", 120_000],
    ["Wed, 23 Dec 2026 12:01:30 GMT", 90_000],
    ["Wed, 23 Dec 2026 11:00:00 GMT", 0],
    ["soon", undefined],
    [undefined, undefined],
  ])("reads Retry-After %s", async (value, expected) => {
    vi.useFakeTimers({
      now: new Date("2026-12-23T12:00:00Z"),
      toFake: ["Date"],
    });
    try {
      const { client } = setup(
        new Response("", {
          status: 429,
          headers: value ? { "retry-after": value } : {},
        }),
      );
      const error = await failure(client.listEtags(CAL));
      expect(error.status).toBe(429);
      expect(error.retryAfterMs).toBe(expected);
    } finally {
      vi.useRealTimers();
    }
  });

  it("marks a status that came from the HTTP response itself", async () => {
    const { client } = setup(new Response("", { status: 401 }));
    expect(await failure(client.listEtags(CAL))).toMatchObject({
      status: 401,
      fromHttp: true,
    });
  });

  it("does not mark the status of one entry inside a 207", async () => {
    const { client } = setup(xml(self + bare(`${SELF}a.ics`, "401 No")));
    expect(await failure(client.listEtags(CAL))).toMatchObject({
      status: 401,
      fromHttp: false,
    });
  });

  it.each([
    ["a redirect the guard refuses", "https://example.com/", true],
    ["a URL that can't be parsed", undefined, true],
    ["a transport error", new TypeError("fetch failed"), false],
  ])("tells a refusal from a network error: %s", async (_, cause, refused) => {
    const { client } = setup(
      cause instanceof Error
        ? cause
        : cause
          ? new Response(null, { status: 302, headers: { location: cause } })
          : xml(self + item("https://[x", etag('"1"'))),
    );
    const error = await failure(client.listEtags(CAL));
    expect(error).toMatchObject({ status: undefined, refused });
  });

  it("works again after a 429", async () => {
    const { client } = setup(new Response("", { status: 429 }), xml(self));
    await failure(client.listEtags(CAL));
    expect(await client.listEtags(CAL)).toEqual([]);
  });

  const secrets = [
    APPLE_ID,
    PASSWORD,
    btoa(`${APPLE_ID}:${PASSWORD}`),
    ACCOUNT,
    "private-token",
  ];
  const leaky = `${APPLE_ID} ${PASSWORD} ${CAL} https://feed.example/private-token.ics`;

  it.each([
    ["an error status", new Response(leaky, { status: 500 })],
    ["a transport error", new TypeError(leaky, { cause: new Error(leaky) })],
    [
      "a redirect off iCloud",
      new Response(null, {
        status: 302,
        headers: { location: "https://private-token.example/1234567890" },
      }),
    ],
    [
      "a malformed redirect",
      new Response(null, {
        status: 302,
        headers: { location: `https://[private-token]/${ACCOUNT}` },
      }),
    ],
    [
      "a bad entry",
      xml(bare(`${SELF}private-token.ics`, "500 Internal Server Error")),
    ],
  ])("leaks nothing through %s", async (_, answer) => {
    const { client } = setup(answer);
    const error = await failure(client.listEtags(CAL));
    for (const secret of secrets) expect(dump(error)).not.toContain(secret);
    expect(error.cause).toBeUndefined();
  });

  it("leaks nothing when given a feed URL", async () => {
    const { client, send } = setup();
    const error = await failure(
      client.listEtags("https://feed.example/private-token.ics"),
    );
    expect(dump(error)).not.toContain("private-token");
    expect(send).not.toHaveBeenCalled();
  });

  it("keeps the network error code", async () => {
    const { client } = setup(
      new TypeError("fetch failed", {
        cause: Object.assign(new Error("x"), { code: "ENOTFOUND" }),
      }),
    );
    const error = await failure(client.listEtags(CAL));
    expect(error.message).toContain("ENOTFOUND");
    expect(error.status).toBeUndefined();
  });
});
