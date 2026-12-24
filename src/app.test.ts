import {
  existsSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type App, shutdownHandler, startApp, warmUp } from "./app.js";
import { hashToken } from "./auth.js";
import type { CalDavClient } from "./caldav/client.js";
import { type Config, ConfigError } from "./config.js";
import type { LogEntry } from "./log.js";

let dir: string;
let logs: LogEntry[];
let apps: App[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "app-test-"));
  logs = [];
  apps = [];
  registry([
    {
      id: "bot",
      tokenHash: hashToken("synthetic-token"),
      scopes: ["calendar:read"],
    },
  ]);
});

afterEach(async () => {
  await Promise.all(apps.map((a) => a.close()));
  rmSync(dir, { recursive: true, force: true });
  vi.useRealTimers();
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
function fakeICloud(): CalDavClient {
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
      resources: hrefs.map(() => ({ ...ref, ics: ICS })),
      missing: [],
    }),
  };
}

async function start(overrides: Partial<Config> = {}): Promise<App> {
  const app = await startApp(config(overrides), {
    client: fakeICloud(),
    log: (e) => void logs.push(e),
  });
  apps.push(app);
  return app;
}

async function listEvents(app: App) {
  const client = new Client({ name: "test", version: "0" });
  const transport = new StreamableHTTPClientTransport(
    new URL(`http://127.0.0.1:${app.port}/mcp`),
    { requestInit: { headers: { authorization: "Bearer synthetic-token" } } },
  );
  await client.connect(transport);
  const result = await client.callTool({
    name: "list_events",
    arguments: {
      start: "2026-10-01T00:00:00Z",
      end: "2026-11-01T00:00:00Z",
    },
  });
  await client.close();
  return result.structuredContent as { events: unknown[] };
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

  it("fails if the port is taken", async () => {
    const other = createServer();
    await new Promise<void>((r) => other.listen(0, r));
    const { port } = other.address() as AddressInfo;
    await expect(start({ port })).rejects.toMatchObject({
      code: "EADDRINUSE",
    });
    other.close();
  });

  it("stops listening when closed", async () => {
    const app = await start();
    apps = [];
    await app.close();
    await expect(fetch(`http://127.0.0.1:${app.port}/mcp`)).rejects.toThrow();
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
