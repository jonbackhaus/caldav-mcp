import { execFile } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { type AddressInfo, connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type App, shutdownHandler, startApp, warmUp } from "./app.js";
import { hashToken } from "./auth.js";
import type { CalDavClient } from "./caldav/client.js";
import { type Config, ConfigError } from "./config.js";
import type { LogEntry } from "./log.js";

/** The windows queried, to see the warm-ups, which answer nobody. */
const queried = vi.hoisted(() => [] as unknown[]);
vi.mock("./query/query.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./query/query.js")>();
  const createQuery: typeof real.createQuery = (options) => {
    const query = real.createQuery(options);
    return {
      ...query,
      listEvents: (request, allowed) => {
        queried.push(request);
        return query.listEvents(request, allowed);
      },
    };
  };
  return { ...real, createQuery };
});

let dir: string;
let logs: LogEntry[];
let apps: App[];
let sockets: Socket[];
/** Lets through whatever a test left held, so that close() can finish. */
let releases: (() => void)[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "app-test-"));
  logs = [];
  apps = [];
  sockets = [];
  releases = [];
  queried.length = 0;
  pinged.mockClear();
  registry([
    {
      id: "bot",
      tokenHash: hashToken("synthetic-token"),
      scopes: ["calendar:read"],
    },
  ]);
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const socket of sockets) socket.destroy();
  for (const release of releases) release();
  await Promise.all(apps.map((a) => a.close()));
  rmSync(dir, { recursive: true, force: true });
});

const registry = (content: unknown) =>
  writeFileSync(
    join(dir, "clients.json"),
    typeof content === "string" ? content : JSON.stringify(content),
  );

const config = (overrides: Partial<Config> = {}): Config => ({
  appleId: "someone@example.com",
  appPassword: "synthetic-password",
  clientRegistryPath: join(dir, "clients.json"),
  port: 0,
  dataDir: join(dir, "data"),
  healthPingUrl: undefined,
  syncMode: "auto",
  referenceZone: "America/New_York",
  maxWindowDays: 366,
  ...overrides,
});

const ICS = [
  "BEGIN:VCALENDAR",
  "VERSION:2.0",
  "BEGIN:VEVENT",
  "UID:synthetic",
  "DTSTART:20261007T120000Z",
  "END:VEVENT",
  "END:VCALENDAR",
].join("\r\n");

/** One calendar with one event; never touches the network. */
function fakeICloud(ics = ICS): CalDavClient {
  const ref = { href: "/a/1.ics", etag: "1" };
  return {
    discover: async () => "https://caldav.icloud.com/home/",
    listCalendars: async () => [
      {
        id: "/a/",
        url: "https://caldav.icloud.com/a/",
        name: "Synthetic",
        color: undefined,
        ctag: "c",
        syncToken: "t",
        kind: "calendar",
        feedUrl: undefined,
      },
    ],
    syncChanges: async () => ({
      tokenRejected: false,
      changed: [ref],
      deleted: [],
      token: "t",
      truncated: false,
    }),
    listEtags: async () => [ref],
    fetchResources: async (_, hrefs) => ({
      resources: hrefs.map(() => ({ ...ref, ics })),
      missing: [],
    }),
  };
}

/** A fake whose first request is answered only when released. */
function heldICloud() {
  const client = fakeICloud();
  const held = new Promise<void>((release) => releases.push(release));
  const discover = client.discover;
  client.discover = async () => {
    await held;
    return discover();
  };
  const release = () => {
    for (const r of releases) r();
  };
  return { client, release };
}

/** Pings go here: no test may reach the real service. */
const pinged = vi.fn<typeof fetch>(async () => new Response("OK"));
const PING_URL = "https://hc.example/synthetic-ping";

async function start(
  overrides: Partial<Config> = {},
  client: CalDavClient = fakeICloud(),
): Promise<App> {
  const app = await startApp(config(overrides), {
    client,
    pingFetch: pinged,
    log: (e) => void logs.push(e),
  });
  apps.push(app);
  return app;
}

/** Closes an app now, so that afterEach does not close it again. */
async function stop(app: App): Promise<void> {
  apps = apps.filter((a) => a !== app);
  await app.close();
}

const OCTOBER = {
  start: "2026-10-01T00:00:00Z",
  end: "2026-11-01T00:00:00Z",
};

async function callListEvents(app: App, window = OCTOBER) {
  const client = new Client({ name: "test", version: "0" });
  const transport = new StreamableHTTPClientTransport(
    new URL(`http://127.0.0.1:${app.port}/mcp`),
    { requestInit: { headers: { authorization: "Bearer synthetic-token" } } },
  );
  await client.connect(transport);
  const result = await client.callTool({
    name: "list_events",
    arguments: window,
  });
  await client.close();
  return result;
}

async function listEvents(app: App, window = OCTOBER) {
  const result = await callListEvents(app, window);
  return result.structuredContent as { events: unknown[]; stale: boolean };
}

async function takenPort() {
  const other = createServer();
  await new Promise<void>((r) => other.listen(0, r));
  const { port } = other.address() as AddressInfo;
  return { port, free: () => void other.close() };
}

/** A connection the server has accepted, that has sent `text`. */
async function open(port: number, text = ""): Promise<Socket> {
  const socket = connect(port, "127.0.0.1");
  sockets.push(socket);
  socket.on("error", () => {});
  await new Promise<void>((r) => socket.once("connect", r));
  if (text) socket.write(text);
  return socket;
}

describe("startApp", () => {
  it("creates the data directory for its owner and serves", async () => {
    const app = await start();
    expect(statSync(join(dir, "data")).mode & 0o777).toBe(0o700);
    expect(existsSync(join(dir, "data", "cache.db"))).toBe(true);
    await vi.waitFor(async () =>
      expect((await listEvents(app)).events).toHaveLength(1),
    );
    expect(logs).toContainEqual({ msg: "listening", port: app.port });
  });

  it("syncs at startup in manual mode too", async () => {
    const app = await start({ syncMode: "manual" });
    expect((await listEvents(app)).events).toHaveLength(1);
  });

  it.each([
    ['[{"tokenHash": "Synthetic-secret', "not valid JSON"],
    ['{"Synthetic-secret": 1}', "must be an array"],
    ['[{"id": "Synthetic-secret"}]', "tokenHash"],
  ])("refuses a bad registry, quoting none of it", async (text, why) => {
    registry(text);
    const error = await start().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as Error).message).toContain(why);
    expect((error as Error).message).not.toContain("Synthetic-secret");
  });

  it("refuses a missing registry", async () => {
    const path = join(dir, "no-such.json");
    await expect(start({ clientRegistryPath: path })).rejects.toThrow(
      "CLIENT_REGISTRY_PATH",
    );
  });

  it("fails if the port is taken, having sent iCloud nothing", async () => {
    const other = await takenPort();
    const client = fakeICloud();
    const discover = vi.spyOn(client, "discover");
    const closed = vi.spyOn(DatabaseSync.prototype, "close");
    await expect(start({ port: other.port }, client)).rejects.toMatchObject({
      code: "EADDRINUSE",
    });
    expect(discover).not.toHaveBeenCalled();
    expect(closed).toHaveBeenCalledOnce();
    other.free();
  });

  it.each(["a file", "a corrupt cache"])(
    "names DATA_DIR, and no path, if it is %s",
    async (what) => {
      const dataDir = join(dir, "Synthetic-secret");
      if (what === "a file") writeFileSync(dataDir, "");
      else {
        mkdirSync(dataDir);
        writeFileSync(join(dataDir, "cache.db"), "not a database ".repeat(99));
      }
      const error = await start({ dataDir }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ConfigError);
      expect((error as Error).message).toMatch(
        /^DATA_DIR: cannot open the cache: [A-Z_]+$/,
      );
    },
  );

  it("stops listening and closes the cache when closed", async () => {
    const app = await start();
    const closed = vi.spyOn(DatabaseSync.prototype, "close");
    await stop(app);
    expect(closed).toHaveBeenCalledOnce();
    await expect(fetch(`http://127.0.0.1:${app.port}/mcp`)).rejects.toThrow();
  });

  it.each([
    ["an idle", ""],
    ["a half-sent", "POST /mcp HTTP/1.1\r\nHost: x\r\n"],
  ])("does not wait for %s connection to close", async (_, text) => {
    const app = await start();
    await open(app.port, text);
    // Accepted in order, so once this is answered the first one is too.
    const second = await open(app.port, "GET / HTTP/1.1\r\nHost: x\r\n\r\n");
    await new Promise((r) => second.once("data", r));
    const began = performance.now();
    await stop(app);
    expect(performance.now() - began).toBeLessThan(3000);
  });
});

describe("startApp wiring", () => {
  const HOUR = 3_600_000;
  const fakeClock = () =>
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });

  it("keeps checking in auto mode, until closed", async () => {
    fakeClock();
    const client = fakeICloud();
    const checks = vi.spyOn(client, "listCalendars");
    const app = await start({}, client);
    await vi.advanceTimersByTimeAsync(HOUR / 6);
    const before = checks.mock.calls.length;
    expect(before).toBeGreaterThan(1);
    await stop(app);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(checks).toHaveBeenCalledTimes(before);
  });

  it("does not check on a schedule in manual mode", async () => {
    fakeClock();
    const client = fakeICloud();
    const checks = vi.spyOn(client, "listCalendars");
    await start({ syncMode: "manual" }, client);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(checks).toHaveBeenCalledOnce();
  });

  it("checks before a query in manual mode, where age is not staleness", async () => {
    fakeClock();
    const client = fakeICloud();
    const list = client.listCalendars;
    // Each check ends an hour after the moment its answer covers.
    client.listCalendars = vi.fn(async (home: string) => {
      vi.setSystemTime(Date.now() + HOUR);
      return list(home);
    });
    const app = await start({ syncMode: "manual" }, client);
    await vi.advanceTimersByTimeAsync(HOUR / 30);
    const found = await listEvents(app);
    expect(client.listCalendars).toHaveBeenCalledTimes(2);
    expect(found).toMatchObject({ stale: false });
    expect(found.events).toHaveLength(1);
  });

  it("answers stale when a check cannot write to the cache", async () => {
    fakeClock();
    const app = await start({ syncMode: "manual" });
    expect(await listEvents(app)).toMatchObject({ stale: false });
    // Holds the write lock, so that every write fails but reads still work.
    const other = new DatabaseSync(join(dir, "data", "cache.db"));
    try {
      other.exec("BEGIN IMMEDIATE");
      await vi.advanceTimersByTimeAsync(HOUR / 30);
      const found = await listEvents(app);
      expect(found.stale).toBe(true);
      expect(found.events).toHaveLength(1);
    } finally {
      other.close();
    }
  });

  it("limits the window to maxWindowDays", async () => {
    const result = await callListEvents(await start({ maxWindowDays: 2 }));
    expect(result).toMatchObject({
      isError: true,
      content: [{ text: "time window longer than 2 days" }],
    });
  });

  it("places all-day events in referenceZone", async () => {
    const allDay = ICS.replace("T120000Z", "").replace(
      "DTSTART:",
      "DTSTART;VALUE=DATE:",
    );
    const app = await start(
      { referenceZone: "Pacific/Kiritimati" },
      fakeICloud(allDay),
    );
    // 7 October there ends at 10:00 UTC; in New York it starts at 04:00.
    const window = {
      start: "2026-10-07T00:00:00Z",
      end: "2026-10-07T01:00:00Z",
    };
    await vi.waitFor(async () =>
      expect((await listEvents(app, window)).events).toHaveLength(1),
    );
  });

  it("warms up once the first check has filled an empty cache", async () => {
    const held = heldICloud();
    await start({}, held.client);
    expect(queried).toHaveLength(0);
    held.release();
    await vi.waitFor(() => expect(queried).toHaveLength(1));
  });

  it("warms up a kept cache without waiting for iCloud", async () => {
    const first = await start();
    await vi.waitFor(() => expect(queried).toHaveLength(1));
    await stop(first);
    queried.length = 0;
    await start({}, heldICloud().client);
    expect(queried).toHaveLength(1);
  });
});

describe("/health and paging", () => {
  const get = (app: App, path = "/health", init?: RequestInit) =>
    fetch(`http://127.0.0.1:${app.port}${path}`, init);

  it("answers without a token, telling only the age of the sync", async () => {
    const app = await start();
    await vi.waitFor(async () => expect((await get(app)).status).toBe(200));
    const res = await get(app, "/health?x=1");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("content-type")).toBe("application/json");
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({
      status: "ok",
      lastSuccessfulSyncAt: expect.stringMatching(/^\d{4}-.*Z$/),
      ageSeconds: expect.any(Number),
    });
    expect(Number.isInteger(body.ageSeconds)).toBe(true);
  });

  it.each(["POST", "PUT", "DELETE"])("answers 405 to %s", async (method) => {
    const res = await get(await start(), "/health", { method });
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("GET, HEAD");
  });

  it("answers HEAD as GET, without a body", async () => {
    const held = heldICloud();
    const app = await start({}, held.client);
    const check = async (code: number) => {
      const res = await get(app, "/health", { method: "HEAD" });
      expect(res.status).toBe(code);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("content-type")).toBe("application/json");
      expect(await res.text()).toBe("");
    };
    await check(503);
    held.release();
    await vi.waitFor(() => check(200));
  });

  it.each([
    ["as it is", (port: number) => `${port}`],
    ["with blanks around it", (port: number) => ` ${port}\t`],
  ])("passes the image's HEALTHCHECK with PORT %s", async (_, env) => {
    const app = await start();
    await vi.waitFor(async () => expect((await get(app)).status).toBe(200));
    const dockerfile = readFileSync(
      new URL("../Dockerfile", import.meta.url),
      "utf8",
    );
    const [, command] = /^\s*CMD (\["node", "-e".*\])$/m.exec(dockerfile) ?? [];
    const [, ...args] = JSON.parse(command as string) as string[];
    // Rejects on a non-zero exit.
    await promisify(execFile)(process.execPath, args, {
      env: { PORT: env(app.port) },
    });
  });

  it("answers 503 while starting, and asks iCloud nothing", async () => {
    const held = heldICloud();
    const discover = vi.spyOn(held.client, "discover");
    const app = await start({ syncMode: "manual" }, held.client);
    for (let i = 0; i < 3; i++) {
      const res = await get(app);
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({
        status: "starting",
        lastSuccessfulSyncAt: null,
        ageSeconds: null,
      });
    }
    expect(discover).toHaveBeenCalledOnce();
  });

  it("starts no check, even when one is due", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const client = fakeICloud();
    const checks = vi.spyOn(client, "listCalendars");
    const app = await start({ syncMode: "manual" }, client);
    await vi.waitFor(async () => expect((await get(app)).status).toBe(200));
    vi.setSystemTime(Date.now() + 86_400_000);
    // In manual mode age alone is not staleness.
    expect((await get(app)).status).toBe(200);
    expect(checks).toHaveBeenCalledOnce();
  });

  it("goes by the configured mode and the clock", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const app = await start();
    await vi.waitFor(async () => expect((await get(app)).status).toBe(200));
    vi.setSystemTime(Date.now() + 31 * 60_000);
    const res = await get(app);
    expect(await res.json()).toMatchObject({ status: "stale" });
  });

  it("pings after a pass, and by the configured mode", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    await start({ healthPingUrl: PING_URL });
    await vi.advanceTimersByTimeAsync(600_000);
    expect(pinged.mock.calls.length).toBeGreaterThan(1);
    expect(String(pinged.mock.calls[0]?.[0])).toBe(PING_URL);
  });

  it("pings once in manual mode", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const app = await start({ healthPingUrl: PING_URL, syncMode: "manual" });
    await vi.advanceTimersByTimeAsync(600_000);
    await listEvents(app);
    expect(pinged).toHaveBeenCalledOnce();
  });

  it("aborts a ping in progress when closed", async () => {
    pinged.mockImplementationOnce(
      (_, init) =>
        new Promise((_, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error()));
        }),
    );
    const app = await start({ healthPingUrl: PING_URL });
    await vi.waitFor(() => expect(pinged).toHaveBeenCalled());
    await stop(app);
    expect(pinged.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  });

  it("warns that paging is off without a URL", async () => {
    await start();
    expect(logs).toContainEqual({
      level: "warn",
      msg: "HEALTHCHECK_PING_URL is not set: paging is off",
    });
    expect(pinged).not.toHaveBeenCalled();
  });
});

describe("warmUp", () => {
  it("queries one day", async () => {
    const listEvents = vi.fn(async () => ({
      events: [],
      asOf: null,
      stale: true,
      warnings: [],
    }));
    await warmUp({ listEvents }, () => {});
    const [[window]] = listEvents.mock.calls as unknown as [
      [{ start: Date; end: Date }],
    ];
    expect(window.end.getTime() - window.start.getTime()).toBe(86_400_000);
  });

  it("logs a failure by name, and does not throw", async () => {
    const listEvents = async () => {
      throw new TypeError("Synthetic-secret");
    };
    await warmUp({ listEvents }, (e) => void logs.push(e));
    expect(logs).toEqual([
      { level: "error", msg: "warm-up failed", error: "TypeError" },
    ]);
  });
});

describe("shutdownHandler", () => {
  const exits = () => vi.fn<(code: number) => void>();

  it("closes, then exits", async () => {
    const exit = exits();
    const close = vi.fn(async () => {});
    shutdownHandler(close, exit)();
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
    expect(close).toHaveBeenCalledOnce();
  });

  it("exits at once on a second signal", () => {
    const exit = exits();
    const close = vi.fn(() => new Promise<void>(() => {}));
    const shutdown = shutdownHandler(close, exit);
    shutdown();
    shutdown();
    expect(exit).toHaveBeenCalledWith(1);
    expect(close).toHaveBeenCalledOnce();
  });

  it("does not wait for ever", () => {
    vi.useFakeTimers();
    const exit = exits();
    shutdownHandler(() => new Promise<void>(() => {}), exit)();
    vi.advanceTimersByTime(7999);
    expect(exit).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("exits non-zero if closing fails", async () => {
    const exit = exits();
    shutdownHandler(async () => {
      throw new Error("synthetic");
    }, exit)();
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
  });
});
