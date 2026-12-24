import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hashToken, parseClientRegistry, type Scope } from "../auth.js";
import { type Cache, openCache } from "../cache/cache.js";
import { createHttpServer, type HttpOptions, MAX_BODY_BYTES } from "../http.js";
import type { LogEntry } from "../log.js";
import { createQuery } from "../query/query.js";
import { createMcpServer, type McpDependencies } from "./server.js";

const NOW = Date.parse("2026-10-15T12:00:00Z");
const entry = (id: string, scopes: Scope[], calendars?: string[]) => ({
  id,
  tokenHash: hashToken(`token-${id}`),
  scopes,
  ...(calendars ? { calendars } : {}),
});
const registry = parseClientRegistry([
  entry("all", ["calendar:read"]),
  entry("home", ["calendar:read"], ["/home/"]),
  entry("work", ["calendar:write"], ["/work/"]),
  entry("gone", ["calendar:read"], ["/home/", "/gone/"]),
  entry("none", []),
]);

const ics = (...vevents: string[][]) =>
  [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    ...vevents.flatMap((lines) => ["BEGIN:VEVENT", ...lines, "END:VEVENT"]),
    "END:VCALENDAR",
  ].join("\r\n");
const at = (uid: string, start: string, ...lines: string[]) =>
  ics([`UID:${uid}`, `DTSTART:${start}`, ...lines]);

const HOME = {
  "timed.ics": at("timed", "20261007T120000Z", "DURATION:PT1H"),
  "allday.ics": ics(["UID:allday", "DTSTART;VALUE=DATE:20261008"]),
  "zero.ics": at("zero", "20261009T120000Z"),
  "moved.ics": ics(
    ["UID:moved", "DTSTART:20261001T150000Z", "RRULE:FREQ=WEEKLY;COUNT=3"],
    ["UID:moved", "RECURRENCE-ID:20261008T150000Z", "DTSTART:20261010T090000Z"],
  ),
  // Two instances moved onto one time.
  "tie.ics": ics(
    ["UID:tie", "DTSTART:20261001T120000Z", "RRULE:FREQ=DAILY;COUNT=3"],
    ["UID:tie", "RECURRENCE-ID:20261002T120000Z", "DTSTART:20261012T120000Z"],
    ["UID:tie", "RECURRENCE-ID:20261003T120000Z", "DTSTART:20261012T120000Z"],
  ),
  "bad.ics": at("bad", "garbage", "SUMMARY:Synthetic-secret"),
  "days.ics": ics([
    "UID:days",
    "DTSTART;VALUE=DATE:20261020",
    "RRULE:FREQ=DAILY;COUNT=3",
  ]),
};
const WORK = { "work.ics": at("work-event", "20261007T120000Z") };

let dir: string;
let cache: Cache;
let server: Server | undefined;
let url: URL;
let logs: LogEntry[];
let check: ReturnType<typeof vi.fn<() => Promise<void>>>;
const clients: Client[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mcp-test-"));
  cache = openCache(join(dir, "cache.db"));
  logs = [];
  check = vi.fn(async () => {});
});

afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  server?.closeAllConnections();
  server?.close();
  server = undefined;
  cache.close();
  rmSync(dir, { recursive: true, force: true });
});

function seed(): void {
  cache.syncCalendars(
    [
      ["/home/", "Home"],
      ["/work/", "Secret Work"],
    ].map(([id, name]) => ({
      id: id as string,
      name: name as string,
      kind: "calendar" as const,
      color: undefined,
    })),
  );
  for (const [id, resources] of [
    ["/home/", HOME],
    ["/work/", WORK],
  ] as const) {
    cache.applySync(id, {
      upserts: Object.entries(resources).map(([href, text]) => ({
        href: id + href,
        etag: "1",
        ics: text,
      })),
      deletes: [],
      syncToken: undefined,
      ctag: undefined,
      syncedAt: NOW,
      full: true,
    });
  }
}

async function listen(
  overrides: Partial<McpDependencies> = {},
  options: { referenceZone?: string; maxWindowDays?: number } = {},
): Promise<void> {
  const mode = overrides.mode ?? "auto";
  const query = createQuery({
    cache,
    mode,
    now: () => NOW,
    referenceZone: "America/New_York",
    syncFailureUnrecorded: () => false,
    ...options,
  });
  await serve((client) =>
    createMcpServer(client, {
      query,
      sync: { check },
      log,
      ...overrides,
      mode,
    }),
  );
}

const log = (e: LogEntry) => void logs.push(e);

async function serve(mcpServer: HttpOptions["mcpServer"]): Promise<void> {
  server = createHttpServer({
    registry,
    log,
    mcpServer,
    health: () => ({
      code: 503,
      body: {
        status: "starting",
        lastSuccessfulSyncAt: null,
        ageSeconds: null,
      },
    }),
  });
  await new Promise<void>((r) => server?.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  url = new URL(`http://127.0.0.1:${port}/mcp`);
}

async function connect(id = "all"): Promise<Client> {
  const client = new Client({ name: "test", version: "0" });
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: { headers: { authorization: `Bearer token-${id}` } },
  });
  await client.connect(transport);
  clients.push(client);
  // Listing makes the client validate results against each outputSchema.
  await client.listTools();
  return client;
}

interface Outcome {
  isError: boolean;
  text: string;
  // biome-ignore lint/suspicious/noExplicitAny: asserted on by each test
  data: any;
}

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
): Promise<Outcome> {
  const result = await client.callTool({ name, arguments: args });
  const [first] = result.content as { type: string; text: string }[];
  const text = first?.text ?? "";
  const isError = result.isError === true;
  if (!isError) expect(JSON.parse(text)).toEqual(result.structuredContent);
  return { isError, text, data: result.structuredContent };
}

const OCTOBER = {
  start: "2026-10-01T00:00:00Z",
  end: "2026-11-01T00:00:00-04:00",
};
const uidsOf = (o: Outcome) =>
  (o.data.events as { uid: string }[]).map((e) => e.uid);

describe("HTTP", () => {
  beforeEach(async () => {
    seed();
    await listen();
  });

  const send = (init: RequestInit, path = "/mcp") =>
    fetch(new URL(path, url), init);
  const post = (body: string, token = "token-all") =>
    send({
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body,
    });

  it("answers every authentication failure alike", async () => {
    const answers = await Promise.all(
      [undefined, "Basic abc", "Bearer wrong"].map(async (authorization) => {
        const res = await send({
          method: "POST",
          headers: authorization ? { authorization } : {},
          body: "{}",
        });
        return [
          res.status,
          res.headers.get("www-authenticate"),
          await res.text(),
        ];
      }),
    );
    expect(answers[0]?.slice(0, 2)).toEqual([401, "Bearer"]);
    expect(answers[1]).toEqual(answers[0]);
    expect(answers[2]).toEqual(answers[0]);
  });

  it("answers 401 before the body is read", async () => {
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const req = httpRequest(url, {
        method: "POST",
        headers: { "content-length": "1000" },
      });
      req.on("response", (res) => {
        resolve(res.statusCode);
        req.destroy();
      });
      req.on("error", reject);
      // The body is announced but never sent.
      req.flushHeaders();
    });
    expect(status).toBe(401);
  });

  it.each(["GET", "DELETE", "PUT"])("answers 405 to %s", async (method) => {
    const res = await send({ method });
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("POST");
  });

  it.each(["/", "/mcp/x", "/health/x", "//"])(
    "answers 404 to %s",
    async (p) => {
      expect((await fetch(`${url.origin}${p}`)).status).toBe(404);
    },
  );

  it("answers a bad body without quoting it, and lives on", async () => {
    for (const body of ['{"Synthetic-secret', "null", '"Synthetic-secret"']) {
      const res = await post(body);
      expect(res.status).toBe(400);
      expect(await res.text()).not.toContain("Synthetic-secret");
    }
    expect((await post("x".repeat(MAX_BODY_BYTES + 1))).status).toBe(413);
    const client = await connect();
    expect((await client.listTools()).tools).toHaveLength(3);
  });

  it("refuses a batch before any MCP server is made", async () => {
    server?.close();
    const mcpServer = vi.fn<HttpOptions["mcpServer"]>();
    await serve(mcpServer);
    const one = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    for (const batch of [[one, { ...one, id: 2 }], [one], []]) {
      const res = await post(JSON.stringify(batch));
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        jsonrpc: "2.0",
        error: { code: -32600, message: "Invalid Request" },
        id: null,
      });
    }
    expect(mcpServer).not.toHaveBeenCalled();
  });

  it("survives a handler that throws", async () => {
    server?.close();
    await serve(() => {
      throw new TypeError("Synthetic-secret");
    });
    const res = await post("{}");
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain("Synthetic-secret");
    expect(logs).toContainEqual({
      level: "error",
      msg: "request failed",
      error: "TypeError",
    });
  });
});

describe("tools", () => {
  beforeEach(async () => {
    seed();
    await listen();
  });

  it("are described, read-only and typed", async () => {
    const { tools } = await (await connect()).listTools();
    expect(tools.map((t) => t.name)).toEqual([
      "list_calendars",
      "list_events",
      "get_event",
    ]);
    for (const tool of tools) {
      expect(tool.description?.length).toBeGreaterThan(50);
      expect(tool.annotations?.readOnlyHint).toBe(true);
      expect(tool.inputSchema).toMatchObject({
        type: "object",
        additionalProperties: false,
      });
      expect(tool.outputSchema).toMatchObject({ type: "object" });
    }
  });

  it("don't exist for a client without the scope", async () => {
    const client = await connect("none");
    expect((await client.listTools()).tools).toEqual([]);
    const hidden = await call(client, "list_events", OCTOBER);
    const unknown = await call(client, "no_such_tool", OCTOBER);
    expect(hidden.isError).toBe(true);
    expect(hidden.text.replace("list_events", "?")).toBe(
      unknown.text.replace("no_such_tool", "?"),
    );
  });

  it("exist for calendar:write, which implies read", async () => {
    const client = await connect("work");
    expect((await client.listTools()).tools).toHaveLength(3);
  });

  it("list_calendars shows only what is allowed", async () => {
    const found = await call(await connect("home"), "list_calendars");
    expect(found.data).toEqual({
      calendars: [
        {
          id: "/home/",
          name: "Home",
          kind: "calendar",
          color: null,
          lastSyncedAt: "2026-10-15T12:00:00.000Z",
          stale: false,
        },
      ],
      asOf: "2026-10-15T12:00:00.000Z",
      stale: false,
      warnings: [],
    });
    expect(found.text).not.toContain("Secret Work");
  });

  it.each([
    ["list_calendars", {}],
    ["list_events", { ...OCTOBER, calendarIds: ["/home/"] }],
    [
      "get_event",
      { calendarId: "/home/", uid: "timed", start: "2026-10-07T12:00:00Z" },
    ],
  ])("%s warns of an allowed calendar that is missing", async (name, args) => {
    const missing = { type: "missing_calendar", calendarId: "/gone/" };
    const found = await call(await connect("gone"), name, args);
    expect(found.data.stale).toBe(true);
    expect(found.data.warnings).toContainEqual(missing);
    expect(found.text).not.toContain("/work/");
    // Another client learns nothing of it.
    const other = await call(await connect("home"), name, args);
    expect(other.data.stale).toBe(false);
    expect(other.text).not.toContain("/gone/");
  });

  it("list_events returns events, warnings and freshness", async () => {
    const found = await call(await connect("home"), "list_events", OCTOBER);
    expect(uidsOf(found)).toContain("timed");
    expect(uidsOf(found)).not.toContain("work-event");
    expect(found.data.stale).toBe(false);
    expect(found.data.warnings).toEqual([
      {
        calendarId: "/home/",
        calendarName: "Home",
        type: "unreadable_events",
        count: 1,
      },
    ]);
    expect(found.text).not.toContain("Synthetic-secret");
  });

  it.each([
    ["list_events", { calendarIds: ["/work/"] }, { calendarIds: ["/no/"] }],
    [
      "list_events",
      { calendarNames: ["Secret Work"] },
      { calendarNames: ["Nowhere"] },
    ],
    ["get_event", { calendarId: "/work/" }, { calendarId: "/no/" }],
  ])("%s answers hidden as nonexistent: %j", async (name, hidden, absent) => {
    const client = await connect("home");
    const base =
      name === "get_event"
        ? { uid: "work-event", start: "2026-10-07T12:00:00Z" }
        : OCTOBER;
    const a = await call(client, name, { ...base, ...hidden });
    const b = await call(client, name, { ...base, ...absent });
    expect(a).toEqual(b);
    expect(a).toMatchObject({ isError: true, text: "unknown calendar" });
  });

  it.each([
    "2026-10-01",
    "2026-10-01T00:00:00",
    "2026-02-30T00:00:00Z",
    "2027-02-29T00:00:00-05:00",
    "2026-04-31T12:00:00+01:00",
    "2026-13-01T00:00:00Z",
    "2026-10-01T24:00:00Z",
    "2026-10-01T00:00Z",
    "2026-10-01 00:00:00Z",
    "October 1, 2026",
    "",
  ])("list_events rejects the date %j", async (start) => {
    const client = await connect();
    const found = await call(client, "list_events", { ...OCTOBER, start });
    expect(found.isError).toBe(true);
    expect(found.text).toContain("ISO-8601 date-time with Z or an offset");
  });

  it("list_events accepts a leap day and fractions of a second", async () => {
    const found = await call(await connect(), "list_events", {
      start: "2028-02-29T00:00:00Z",
      end: "2028-03-01T00:00:00.000+05:30",
    });
    expect(found.isError).toBe(false);
  });

  it.each(["calendarIds", "calendarNames"])(
    "list_events rejects empty %s",
    async (key) => {
      const found = await call(await connect(), "list_events", {
        ...OCTOBER,
        [key]: [],
      });
      expect(found.isError).toBe(true);
      expect(found.text).toContain(`${key} must not be empty`);
    },
  );

  it.each([
    ["list_calendars", {}],
    ["list_events", OCTOBER],
    [
      "get_event",
      { calendarId: "/home/", uid: "timed", start: "2026-10-07T12:00:00Z" },
    ],
  ])("%s rejects an unknown key", async (name, args) => {
    const client = await connect();
    const found = await call(client, name, { ...args, calendarId_: "/home/" });
    expect(found.isError).toBe(true);
    expect(found.text).toContain("calendarId_");
  });

  it.each([
    [{ end: "2026-09-01T00:00:00Z" }, "invalid time window"],
    [{ end: "2028-01-01T00:00:00Z" }, "time window longer than 366 days"],
  ])("list_events passes on what the core says: %j", async (args, message) => {
    const client = await connect();
    const found = await call(client, "list_events", { ...OCTOBER, ...args });
    expect(found).toMatchObject({ isError: true, text: message });
  });

  it("logs client, tool and counts, nothing of the request", async () => {
    const client = await connect("home");
    await call(client, "list_events", {
      ...OCTOBER,
      calendarIds: ["/home/"],
    });
    expect(logs).toEqual([
      {
        msg: "tool call",
        client: "home",
        tool: "list_events",
        outcome: "ok",
        durationMs: expect.any(Number),
        count: expect.any(Number),
        warnings: 1,
      },
    ]);
  });

  it("keeps concurrent clients apart", async () => {
    const [home, work] = [await connect("home"), await connect("work")];
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        call(i % 2 ? work : home, "list_events", OCTOBER),
      ),
    );
    results.forEach((found, i) => {
      const ids = (found.data.events as { calendarId: string }[]).map(
        (e) => e.calendarId,
      );
      expect(new Set(ids)).toEqual(new Set([i % 2 ? "/work/" : "/home/"]));
    });
  });
});

describe("get_event", () => {
  let client: Client;
  const get = (uid: string, start: string, recurrenceId?: string | null) =>
    call(client, "get_event", {
      calendarId: "/home/",
      uid,
      start,
      ...(recurrenceId === undefined ? {} : { recurrenceId }),
    });

  beforeEach(async () => {
    seed();
    await listen();
    client = await connect();
  });

  it("re-reads every occurrence list_events returned", async () => {
    const listed = await call(client, "list_events", OCTOBER);
    for (const event of listed.data.events) {
      if (event.calendarId !== "/home/") continue;
      const found = await get(event.uid, event.start, event.recurrenceId);
      expect(found.data.event).toEqual(event);
    }
  });

  it("finds a timed event by its instant, in any offset", async () => {
    const found = await get("timed", "2026-10-07T08:00:00-04:00");
    expect(found.data).toMatchObject({
      event: { uid: "timed", start: "2026-10-07T12:00:00+00:00" },
      asOf: "2026-10-15T12:00:00.000Z",
      stale: false,
      warnings: [{ type: "unreadable_events", count: 1 }],
    });
    // Running at that time, but not starting then.
    expect((await get("timed", "2026-10-07T12:00:01Z")).data.event).toBeNull();
  });

  it("finds an all-day event by its date, and only so", async () => {
    const found = await get("allday", "2026-10-08");
    expect(found.data.event).toMatchObject({ allDay: true });
    expect((await get("allday", "2026-10-09")).data.event).toBeNull();
    expect(
      (await get("allday", "2026-10-08T00:00:00-04:00")).data.event,
    ).toBeNull();
    expect((await get("timed", "2026-10-07")).data.event).toBeNull();
  });

  it("finds an event without duration", async () => {
    const found = await get("zero", "2026-10-09T12:00:00Z");
    expect(found.data.event).toMatchObject({ uid: "zero" });
  });

  it("finds a moved occurrence where it is now", async () => {
    const found = await get("moved", "2026-10-10T09:00:00Z");
    expect(found.data.event).toMatchObject({
      recurrenceId: "2026-10-08T15:00:00.000Z",
    });
    expect((await get("moved", "2026-10-08T15:00:00Z")).data.event).toBeNull();
  });

  it.each([
    "2026-10-08T15:00:00Z",
    "2026-10-08T11:00:00-04:00",
    "2026-10-08T20:30:00.000+05:30",
  ])("compares a recurrenceId by its instant: %s", async (recurrenceId) => {
    const found = await get("moved", "2026-10-10T09:00:00Z", recurrenceId);
    expect(found.data.event).toMatchObject({
      recurrenceId: "2026-10-08T15:00:00.000Z",
    });
  });

  it("does not match another or a null recurrenceId", async () => {
    for (const recurrenceId of ["2026-10-08T15:00:01Z", "2026-10-08", null]) {
      const found = await get("moved", "2026-10-10T09:00:00Z", recurrenceId);
      expect(found.data.event).toBeNull();
    }
  });

  it.each(["garbage", "", "2026-10-08T15:00:00", "2026-02-30"])(
    "rejects the recurrenceId %j",
    async (recurrenceId) => {
      const found = await get("moved", "2026-10-10T09:00:00Z", recurrenceId);
      expect(found.isError).toBe(true);
      expect(found.text).toContain("recurrenceId must be");
    },
  );

  it("matches an all-day series' recurrenceId by its date", async () => {
    const found = await get("days", "2026-10-21", "2026-10-21");
    expect(found.data.event).toMatchObject({ recurrenceId: "2026-10-21" });
    for (const other of ["2026-10-22", "2026-10-21T00:00:00Z", null]) {
      expect((await get("days", "2026-10-21", other)).data.event).toBeNull();
    }
  });

  it("does not advise a recurrenceId that was already given", async () => {
    const twin = at("twin", "20261015T120000Z");
    cache.applySync("/home/", {
      upserts: ["a", "b"].map((name) => ({
        href: `/home/twin-${name}.ics`,
        etag: "1",
        ics: twin,
      })),
      deletes: [],
      syncToken: undefined,
      ctag: undefined,
      syncedAt: NOW,
      full: false,
    });
    const found = await get("twin", "2026-10-15T12:00:00Z", null);
    expect(found.isError).toBe(true);
    expect(found.text).toBe(
      "more than one event matches, even with this recurrenceId; get_event cannot tell them apart, use what list_events returned",
    );
  });

  it("answers null with a warning for an unreadable event", async () => {
    const found = await get("bad", "2026-10-07T12:00:00Z");
    expect(found.data).toMatchObject({
      event: null,
      warnings: [{ type: "unreadable_events", count: 1 }],
    });
  });

  it("never picks one of several", async () => {
    const found = await get("tie", "2026-10-12T12:00:00Z");
    expect(found.isError).toBe(true);
    expect(found.text).toContain("recurrenceId");
    const one = await get(
      "tie",
      "2026-10-12T12:00:00Z",
      "2026-10-03T12:00:00.000Z",
    );
    expect(one.data.event).toMatchObject({
      recurrenceId: "2026-10-03T12:00:00.000Z",
    });
  });

  it.each(["2026-02-30", "2026-10-07T12:00:00", "tomorrow"])(
    "rejects the start %j",
    async (start) => {
      const found = await get("timed", start);
      expect(found.isError).toBe(true);
      expect(found.text).toContain("YYYY-MM-DD");
    },
  );
});

describe("get_event across zones", () => {
  it.each(["Pacific/Kiritimati", "Etc/GMT+12", "America/New_York"])(
    "finds an all-day event in %s, under a one day window",
    async (referenceZone) => {
      seed();
      await listen({}, { referenceZone, maxWindowDays: 1 });
      const found = await call(await connect(), "get_event", {
        calendarId: "/home/",
        uid: "allday",
        start: "2026-10-08",
      });
      expect(found.data.event).toMatchObject({ start: "2026-10-08" });
    },
  );
});

describe("freshness", () => {
  it("is stale for a cache that never synced, in every tool", async () => {
    await listen();
    const client = await connect();
    const nothing = { asOf: null, stale: true };
    expect((await call(client, "list_calendars")).data).toEqual({
      ...nothing,
      calendars: [],
      warnings: [],
    });
    expect((await call(client, "list_events", OCTOBER)).data).toEqual({
      ...nothing,
      events: [],
      warnings: [],
    });
  });

  const everyTool = async (client: Client) => {
    await call(client, "list_calendars");
    await call(client, "list_events", OCTOBER);
    await call(client, "get_event", {
      calendarId: "/home/",
      uid: "timed",
      start: "2026-10-07T12:00:00Z",
    });
  };

  it("manual mode checks before every tool reads the cache", async () => {
    // The first sync happens inside the check: the answer must include it.
    check = vi.fn(async () => {
      if (!cache.calendars().length) seed();
    });
    await listen({ mode: "manual" });
    const client = await connect();
    const found = await call(client, "list_calendars");
    expect(found.data.calendars).toHaveLength(2);
    check.mockClear();
    await everyTool(client);
    expect(check).toHaveBeenCalledTimes(3);
  });

  it("auto mode does not", async () => {
    seed();
    await listen();
    await everyTool(await connect());
    expect(check).not.toHaveBeenCalled();
  });
});

describe("internal errors", () => {
  it("reach neither the client nor the log", async () => {
    seed();
    const fail = () => {
      throw new TypeError("Synthetic-secret");
    };
    await listen({
      query: { listEvents: async () => fail(), listCalendars: fail },
    });
    const client = await connect();
    for (const [name, args] of [
      ["list_calendars", {}],
      ["list_events", OCTOBER],
    ] as const) {
      const found = await call(client, name, args);
      expect(found).toMatchObject({ isError: true, text: "internal error" });
    }
    expect(JSON.stringify(logs)).not.toContain("Synthetic-secret");
    expect(logs[0]).toMatchObject({ outcome: "error", error: "TypeError" });
  });
});
