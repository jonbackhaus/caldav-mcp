import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Cache, openCache } from "../cache/cache.js";
import {
  type CalDavClient,
  CalDavError,
  type CalendarInfo,
  type SyncResult,
} from "../caldav/client.js";
import { createSync } from "./sync.js";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const START = Date.parse("2026-12-24T12:00:00Z");

/** Ids, names and URLs that must never reach a log. */
const ACCOUNT = "1234567890";
const HOME = `https://p42-caldav.icloud.com/${ACCOUNT}/calendars/`;
const id = (cal: string) => `/${ACCOUNT}/calendars/${cal}/`;
const href = (cal: string, name: string) => `${id(cal)}${name}.ics`;
const icsOf = (name: string, version: number) =>
  `BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:uid-${name}\r\nX-V:${version}\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`;

/** An in-memory stand-in for iCloud: every change bumps a calendar's version. */
function fakeICloud(...names: string[]) {
  const make = () => ({
    version: 1,
    items: new Map<string, number>(),
    gone: new Map<string, number>(),
  });
  const calendars = new Map(names.map((n) => [n, make()]));
  const calendar = (cal: string) => {
    const found = calendars.get(cal);
    if (!found) throw new Error(`no fake calendar ${cal}`);
    return found;
  };
  const byUrl = (url: string) => url.split("/").at(-2) as string;
  const etag = (version: number) => `"${version}"`;

  const info = (name: string): CalendarInfo => {
    const { version } = calendar(name);
    return {
      id: id(name),
      url: `${HOME}${name}/`,
      name: `Secret ${name}`,
      color: undefined,
      ctag: `c${version}`,
      syncToken: `t${version}`,
      kind: name.startsWith("sub") ? "subscription" : "calendar",
      feedUrl: undefined,
    };
  };

  const client = {
    discover: vi.fn<CalDavClient["discover"]>(async () => HOME),
    listCalendars: vi.fn<CalDavClient["listCalendars"]>(async () =>
      [...calendars.keys()].map(info),
    ),
    syncChanges: vi.fn<CalDavClient["syncChanges"]>(async (url, token) => {
      const name = byUrl(url);
      const { version, items, gone } = calendar(name);
      const since = token ? Number(token.slice(1)) : 0;
      return {
        tokenRejected: false,
        changed: [...items]
          .filter(([, v]) => v > since)
          .map(([n, v]) => ({ href: href(name, n), etag: etag(v) })),
        deleted: token
          ? [...gone].filter(([, v]) => v > since).map(([n]) => href(name, n))
          : [],
        token: `t${version}`,
        truncated: false,
      };
    }),
    listEtags: vi.fn<CalDavClient["listEtags"]>(async (url) => {
      const name = byUrl(url);
      return [...calendar(name).items].map(([n, v]) => ({
        href: href(name, n),
        etag: etag(v),
      }));
    }),
    fetchResources: vi.fn<CalDavClient["fetchResources"]>(
      async (url, hrefs) => {
        const name = byUrl(url);
        const resources = [];
        const missing = [];
        for (const h of hrefs) {
          const n = h.slice(id(name).length, -".ics".length);
          const v = calendar(name).items.get(n);
          if (v === undefined) missing.push(h);
          else resources.push({ href: h, etag: etag(v), ics: icsOf(n, v) });
        }
        return { resources, missing };
      },
    ),
  };

  return {
    client,
    calendars,
    put(cal: string, ...items: string[]) {
      const c = calendar(cal);
      for (const n of items) c.items.set(n, ++c.version);
    },
    remove(cal: string, name: string) {
      const c = calendar(cal);
      c.items.delete(name);
      c.gone.set(name, ++c.version);
    },
    /** A change that the ctag and sync-collection do not show. */
    sneak(cal: string, name: string) {
      calendar(cal).items.set(name, 0);
    },
    /** How many requests have been made, of any kind. */
    requests: () =>
      Object.values(client).reduce((n, f) => n + f.mock.calls.length, 0),
    /** The hrefs asked for by all multigets so far. */
    fetched: () => client.fetchResources.mock.calls.flatMap((c) => c[1]),
    clear() {
      for (const f of Object.values(client)) f.mockClear();
    },
  };
}

const page = (
  cal: string,
  changed: [string, number][],
  token: string,
  truncated: boolean,
): SyncResult => ({
  tokenRejected: false,
  changed: changed.map(([n, v]) => ({ href: href(cal, n), etag: `"${v}"` })),
  deleted: [],
  token,
  truncated,
});

const httpError = (status: number, retryAfterMs?: number) =>
  new CalDavError(
    `CalDAV request failed: HTTP ${status}`,
    status,
    retryAfterMs,
    false,
    true,
  );
const entryError = (status: number) =>
  new CalDavError(`CalDAV response has a failed entry: HTTP ${status}`, status);
const offline = () => new CalDavError("CalDAV request failed: TypeError");

let dir: string;
let cache: Cache;
let logged: Record<string, string | number>[];
let started: ReturnType<typeof createSync>[];

beforeEach(() => {
  vi.useFakeTimers({ now: START });
  dir = mkdtempSync(join(tmpdir(), "sync-test-"));
  cache = openCache(join(dir, "cache.db"));
  logged = [];
  started = [];
});

afterEach(async () => {
  await Promise.all(started.map((s) => s.stop()));
  vi.useRealTimers();
  cache.close();
  rmSync(dir, { recursive: true, force: true });
});

function setup(
  server: ReturnType<typeof fakeICloud>,
  mode: "auto" | "manual" = "manual",
  random = () => 0.5,
) {
  const sync = createSync({
    client: server.client,
    cache,
    mode,
    random,
    log: (entry) => logged.push(entry),
  });
  started.push(sync);
  return sync;
}

const later = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const names = (cal: string) =>
  cache.etags(id(cal)).map((r) => r.href.slice(id(cal).length, -4));
const cached = (cal: string) => {
  const found = cache.calendars().find((c) => c.id === id(cal));
  if (!found) throw new Error(`not cached: ${cal}`);
  return found;
};

/** Two calendars with a resource each, synced once, with call counts reset. */
async function synced() {
  const server = fakeICloud("a", "b");
  server.put("a", "one");
  server.put("b", "two");
  const sync = setup(server);
  await sync.check();
  server.clear();
  await later(MINUTE);
  return { server, sync };
}

describe("a first check", () => {
  it("fills the cache and reports ok", async () => {
    const server = fakeICloud("a", "b", "sub");
    server.put("a", "one", "two");
    const sync = setup(server);
    expect(sync.status()).toEqual({
      state: "starting",
      lastSuccessfulSyncAt: undefined,
      lastReconcile: undefined,
    });

    await sync.check();

    expect(names("a")).toEqual(["one", "two"]);
    expect(cache.resources([id("a")]).map((r) => r.uid)).toEqual([
      "uid-one",
      "uid-two",
    ]);
    expect(cached("a")).toMatchObject({
      ctag: "c3",
      syncToken: "t3",
      lastSyncedAt: START,
      lastError: undefined,
    });
    expect(sync.status()).toEqual({
      state: "ok",
      lastSuccessfulSyncAt: START,
      lastReconcile: { at: START, differences: 0 },
    });
  });

  it("lists a subscription but does not sync it", async () => {
    const server = fakeICloud("a", "sub");
    await setup(server).check();
    expect(cached("sub")).toMatchObject({ kind: "subscription" });
    const urls = [
      ...server.client.syncChanges.mock.calls,
      ...server.client.listEtags.mock.calls,
    ].map((c) => c[0]);
    expect(urls).toEqual([`${HOME}a/`, `${HOME}a/`]);
  });
});

describe("a later check", () => {
  it("only lists the home when nothing changed", async () => {
    const { server, sync } = await synced();
    await sync.check();
    expect(server.requests()).toBe(1);
    expect(server.client.listCalendars).toHaveBeenCalledOnce();
    expect(cached("a").lastSyncedAt).toBe(START + MINUTE);
    expect(sync.status().lastSuccessfulSyncAt).toBe(START + MINUTE);
  });

  it("syncs only the calendar that changed, from its token", async () => {
    const { server, sync } = await synced();
    server.put("a", "new");
    server.remove("a", "one");
    await sync.check();
    expect(server.client.syncChanges.mock.calls).toEqual([[`${HOME}a/`, "t2"]]);
    expect(server.fetched()).toEqual([href("a", "new")]);
    expect(server.client.listEtags).not.toHaveBeenCalled();
    expect(names("a")).toEqual(["new"]);
    expect(cached("a")).toMatchObject({ ctag: "c4", syncToken: "t4" });
  });

  it("treats a listing without a ctag as changed", async () => {
    const { server, sync } = await synced();
    const list = await server.client.listCalendars(HOME);
    server.client.listCalendars.mockResolvedValue(
      list.map((c) => ({ ...c, ctag: undefined })),
    );
    await sync.check();
    expect(server.client.syncChanges).toHaveBeenCalledTimes(2);
  });

  it("stores the ctag listed before fetching", async () => {
    const { server, sync } = await synced();
    server.put("a", "new");
    const fetch = server.client.fetchResources.getMockImplementation();
    server.client.fetchResources.mockImplementationOnce(async (url, hrefs) => {
      server.put("a", "during");
      return fetch?.(url, hrefs) as ReturnType<CalDavClient["fetchResources"]>;
    });
    await sync.check();
    expect(cached("a").ctag).toBe("c3");

    await later(MINUTE);
    await sync.check();
    expect(names("a")).toEqual(["during", "new", "one"]);
    expect(cached("a").ctag).toBe("c4");
  });

  it("deletes a changed resource that is gone by the multiget", async () => {
    const { server, sync } = await synced();
    server.put("a", "one");
    server.client.fetchResources.mockResolvedValueOnce({
      resources: [],
      missing: [href("a", "one")],
    });
    await sync.check();
    expect(names("a")).toEqual([]);
  });
});

describe("lastSyncedAt", () => {
  /** Answers the next request of a kind only after `ms`. */
  function delay(
    server: ReturnType<typeof fakeICloud>,
    method: "syncChanges" | "fetchResources",
    ms: number,
  ) {
    const real = server.client[method].getMockImplementation() as (
      ...args: unknown[]
    ) => Promise<never>;
    server.client[method].mockImplementationOnce((async (
      ...args: unknown[]
    ) => {
      await new Promise((r) => setTimeout(r, ms));
      return real(...args);
    }) as never);
  }

  it("of an unchanged calendar is when the home was listed", async () => {
    const { server, sync } = await synced();
    server.put("a", "new");
    delay(server, "fetchResources", 40 * SECOND);
    const check = sync.check();
    await later(40 * SECOND);
    await check;
    expect(cached("b").lastSyncedAt).toBe(START + MINUTE);
  });

  it("of a synced calendar is when the last change list was asked for", async () => {
    const { server, sync } = await synced();
    server.put("a", "x", "y");
    server.client.syncChanges.mockImplementationOnce(async () => {
      await new Promise((r) => setTimeout(r, 10 * SECOND));
      return page("a", [["x", 3]], "p1", true);
    });
    server.client.syncChanges.mockImplementationOnce(async () => {
      await new Promise((r) => setTimeout(r, 10 * SECOND));
      return page("a", [["y", 4]], "t4", false);
    });
    const check = sync.check();
    await later(20 * SECOND);
    await check;
    expect(cached("a").lastSyncedAt).toBe(START + MINUTE + 10 * SECOND);
  });
});

describe("a calendar without a stored token", () => {
  it("lists everything and fetches only what differs", async () => {
    const server = fakeICloud("a");
    server.put("a", "same", "new");
    cache.syncCalendars([
      { id: id("a"), kind: "calendar", name: "", color: "" },
    ]);
    cache.applySync(id("a"), {
      upserts: [
        { href: href("a", "same"), etag: '"2"', ics: "x" },
        { href: href("a", "stale"), etag: '"9"', ics: "x" },
      ],
      deletes: [],
      syncToken: undefined,
      ctag: undefined,
      syncedAt: undefined,
      full: false,
    });

    await setup(server).check();

    expect(server.client.syncChanges.mock.calls).toEqual([
      [`${HOME}a/`, undefined],
    ]);
    expect(server.fetched()).toEqual([href("a", "new")]);
    expect(names("a")).toEqual(["new", "same"]);
    // Removed by the full list itself, not found later by the reconcile.
    expect(logged).toEqual([]);
  });

  it("continues a truncated full list, and starts over if cut off", async () => {
    const server = fakeICloud("a");
    server.put("a", "one", "two");
    server.client.syncChanges
      .mockResolvedValueOnce(page("a", [["one", 2]], "p1", true))
      .mockRejectedValueOnce(entryError(500));
    const sync = setup(server);

    await sync.check();

    expect(server.client.syncChanges.mock.calls[1]?.[1]).toBe("p1");
    expect(names("a")).toEqual(["one"]);
    expect(cached("a")).toMatchObject({
      ctag: undefined,
      syncToken: undefined,
      lastSyncedAt: undefined,
    });

    server.clear();
    await later(MINUTE);
    await sync.check();
    expect(server.client.syncChanges.mock.calls[0]?.[1]).toBeUndefined();
    expect(server.fetched()).toEqual([href("a", "two")]);
    expect(cached("a")).toMatchObject({ ctag: "c3", syncToken: "t3" });
  });
});

describe("a truncated answer", () => {
  it("is applied step by step, keeping the progress made", async () => {
    const { server, sync } = await synced();
    server.put("a", "x", "y");
    server.client.syncChanges
      .mockResolvedValueOnce(page("a", [["x", 3]], "p1", true))
      .mockRejectedValueOnce(entryError(500));

    await sync.check();

    expect(names("a")).toEqual(["one", "x"]);
    expect(cached("a")).toMatchObject({
      ctag: undefined,
      syncToken: "p1",
      lastSyncedAt: START,
    });

    server.clear();
    server.client.syncChanges.mockResolvedValueOnce(
      page("a", [["y", 4]], "t4", false),
    );
    await later(MINUTE);
    await sync.check();
    expect(server.client.syncChanges.mock.calls[0]?.[1]).toBe("p1");
    expect(names("a")).toEqual(["one", "x", "y"]);
    expect(cached("a")).toMatchObject({
      ctag: "c4",
      syncToken: "t4",
      lastError: undefined,
    });
  });

  it.each([
    ["stays the same", ["p1", "p1"]],
    ["comes back", ["p1", "p2", "p1"]],
    ["is the one sent", ["t2"]],
  ])("fails if the token %s", async (_, tokens) => {
    const { server, sync } = await synced();
    server.put("a", "x");
    for (const token of tokens) {
      server.client.syncChanges.mockResolvedValueOnce(
        page("a", [], token, true),
      );
    }
    await sync.check();
    expect(server.client.syncChanges).toHaveBeenCalledTimes(tokens.length);
    expect(cached("a").lastError).toMatch(/did not advance/);
    expect(cached("a").ctag).toBeUndefined();
  });
});

describe("a rejected token", () => {
  it("falls back to an ETag diff and stores the listed token", async () => {
    const { server, sync } = await synced();
    server.put("a", "new");
    server.remove("a", "one");
    server.client.syncChanges.mockResolvedValueOnce({ tokenRejected: true });
    await sync.check();
    expect(server.client.listEtags).toHaveBeenCalledOnce();
    expect(server.fetched()).toEqual([href("a", "new")]);
    expect(names("a")).toEqual(["new"]);
    expect(cached("a")).toMatchObject({
      ctag: "c4",
      syncToken: "t4",
      lastError: undefined,
    });
  });
});

describe("the reconcile", () => {
  it("runs once a day and counts what the incremental path missed", async () => {
    const { server, sync } = await synced();
    server.sneak("a", "one");
    server.sneak("b", "extra");
    await sync.check();
    expect(server.client.listEtags).not.toHaveBeenCalled();

    await later(24 * HOUR);
    await sync.check();
    expect(server.client.listEtags).toHaveBeenCalledTimes(2);
    expect(names("b")).toEqual(["extra", "two"]);
    expect(sync.status().lastReconcile).toEqual({
      at: START + 24 * HOUR + MINUTE,
      differences: 2,
    });
    expect(logged).toContainEqual(expect.objectContaining({ differences: 1 }));
  });

  it("runs again after a restart", async () => {
    const { server } = await synced();
    server.remove("a", "one");
    server.calendars.get("a")?.gone.clear();
    const sync = setup(server);
    await sync.check();
    expect(names("a")).toEqual([]);
    expect(server.client.listEtags).toHaveBeenCalledTimes(2);
  });

  it("does not count changes the incremental path picks up", async () => {
    const { server, sync } = await synced();
    server.put("a", "new");
    await later(24 * HOUR);
    await sync.check();
    expect(sync.status().lastReconcile?.differences).toBe(0);
  });

  it("is retried after it failed", async () => {
    const server = fakeICloud("a");
    server.client.listEtags.mockRejectedValueOnce(entryError(500));
    const sync = setup(server);
    await sync.check();
    expect(sync.status()).toMatchObject({
      state: "error",
      lastReconcile: undefined,
    });
    await later(MINUTE);
    await sync.check();
    expect(sync.status()).toMatchObject({
      state: "ok",
      lastReconcile: { differences: 0 },
    });
  });
});

describe("one failing calendar", () => {
  it.each([
    ["an HTTP 403", httpError(403)],
    ["a 401 on one entry of a 207", entryError(401)],
    ["a 503 on one entry of a 207", entryError(503)],
    ["an unexpected error", new Error(`boom ${id("a")}`)],
    ["an HTTP 503", httpError(503)],
    ["no response", offline()],
  ])("does not stop the others: %s", async (_, error) => {
    const { server, sync } = await synced();
    server.put("a", "new");
    server.put("b", "new");
    server.client.syncChanges.mockRejectedValueOnce(error);

    await sync.check();

    expect(names("a")).toEqual(["one"]);
    expect(names("b")).toEqual(["new", "two"]);
    expect(cached("a").lastError).toBeDefined();
    expect(cached("a").lastError).not.toContain(ACCOUNT);
    expect(cached("b").lastError).toBeUndefined();
    expect(sync.status()).toMatchObject({
      state: "error",
      lastSuccessfulSyncAt: START,
    });
    expect(JSON.stringify(logged)).not.toContain(ACCOUNT);
    expect(JSON.stringify(logged)).not.toContain("Secret");

    // A first failure holds the calendar back for only a minute.
    server.clear();
    await later(MINUTE);
    await sync.check();
    expect(names("a")).toEqual(["new", "one"]);
    expect(sync.status().state).toBe("ok");
  });

  /** Makes every sync-collection of the named calendars fail. */
  function breakCalendars(
    server: ReturnType<typeof fakeICloud>,
    broken: string[],
    error: CalDavError,
  ) {
    const works = server.client.syncChanges.getMockImplementation();
    server.client.syncChanges.mockImplementation(async (url, token) => {
      if (broken.some((name) => url.endsWith(`/${name}/`))) throw error;
      return (works as CalDavClient["syncChanges"])(url, token);
    });
    const asked = (name: string) =>
      server.client.syncChanges.mock.calls.filter(([url]) =>
        url.endsWith(`/${name}/`),
      ).length;
    return { asked, repair: () => broken.splice(0) };
  }

  it("backs off on its own while the others keep their schedule", async () => {
    const server = fakeICloud("a", "b", "c", "d");
    for (const cal of ["a", "b", "c", "d"]) server.put(cal, "one");
    const broken = ["a", "c"];
    const { asked, repair } = breakCalendars(server, broken, httpError(503));
    const sync = setup(server, "auto");
    sync.start();
    await later(0);
    expect(names("b")).toEqual(["one"]);
    expect(names("d")).toEqual(["one"]);

    for (let i = 0; i < 24; i++) {
      server.put("d", `new${i}`);
      await later(5 * MINUTE);
      expect(names("d")).toContain(`new${i}`);
      // Also while the calendar is only waiting, nothing claims to be well.
      expect(sync.status().state).toBe("error");
      expect(cached("a").lastError).toBeDefined();
    }
    // Two hours: at 0, 5, 10, 15, 25 minutes, then every 30.
    expect(asked("a")).toBeLessThanOrEqual(9);
    expect(asked("a")).toBeGreaterThanOrEqual(7);

    repair();
    await later(35 * MINUTE);
    expect(names("a")).toEqual(["one"]);
    expect(cached("a").lastError).toBeUndefined();
    expect(sync.status().state).toBe("ok");
  });

  it("is left alone for as long as Retry-After says", async () => {
    const { server, sync } = await synced();
    server.put("a", "new");
    const error = httpError(503, 2 * HOUR);
    const { asked } = breakCalendars(server, ["a"], error);
    await sync.check();
    await later(2 * HOUR - 1);
    await sync.check();
    expect(asked("a")).toBe(1);
    await later(MINUTE);
    await sync.check();
    expect(asked("a")).toBe(2);
  });
});

describe("a failure that ends the pass", () => {
  it.each([["a 429", httpError(429)]])(
    "is recorded on every calendar: %s",
    async (_, error) => {
      const { server, sync } = await synced();
      server.put("a", "new");
      server.put("b", "new");
      server.client.syncChanges.mockRejectedValueOnce(error);

      await expect(sync.check()).resolves.toBeUndefined();

      expect(server.client.syncChanges).toHaveBeenCalledOnce();
      expect(cached("a").lastError).toBe(error.message);
      expect(cached("b").lastError).toBe(error.message);
      expect(names("a")).toEqual(["one"]);
      expect(sync.status().state).toBe("error");
    },
  );

  it("includes any failure of the home listing", async () => {
    const { server, sync } = await synced();
    server.client.listCalendars.mockRejectedValueOnce(entryError(401));
    await sync.check();
    expect(cached("a").lastError).toMatch(/401/);
    expect(cached("b").lastError).toMatch(/401/);
    expect(names("a")).toEqual(["one"]);
    expect(sync.status().state).toBe("error");
  });

  it("leaves a subscription's error alone", async () => {
    const server = fakeICloud("a", "sub");
    const sync = setup(server);
    await sync.check();
    server.client.listCalendars.mockRejectedValueOnce(offline());
    await later(MINUTE);
    await sync.check();
    expect(cached("sub").lastError).toBeUndefined();
  });

  it("never rejects, even with a broken cache", async () => {
    const { server, sync } = await synced();
    vi.spyOn(cache, "syncCalendars").mockImplementation(() => {
      throw new Error("disk full");
    });
    vi.spyOn(cache, "calendars").mockImplementationOnce(() => {
      throw new Error("disk full");
    });
    await expect(sync.check()).resolves.toBeUndefined();
    expect(sync.status().state).toBe("error");
    expect(server.client.syncChanges).not.toHaveBeenCalled();
  });

  it("remembers the home URL until the listing fails", async () => {
    const { server, sync } = await synced();
    await sync.check();
    expect(server.client.discover).not.toHaveBeenCalled();
    server.client.listCalendars.mockRejectedValueOnce(offline());
    await later(MINUTE);
    await sync.check();
    await later(MINUTE);
    await sync.check();
    expect(server.client.discover).toHaveBeenCalledOnce();
  });
});

/** Checks just before and at the end of a wait; only the second may go out. */
async function expectWait(
  server: ReturnType<typeof fakeICloud>,
  sync: ReturnType<typeof createSync>,
  ms: number,
) {
  const before = server.client.listCalendars.mock.calls.length;
  await later(ms - 1);
  await sync.check();
  expect(server.client.listCalendars).toHaveBeenCalledTimes(before);
  await later(1);
  await sync.check();
  expect(server.client.listCalendars).toHaveBeenCalledTimes(before + 1);
}

describe("a failure the cache cannot record", () => {
  /** Every write fails, as on a full disk, until repaired. */
  function breakWrites() {
    const writes = ["syncCalendars", "applySync", "markSynced", "recordError"];
    const spies = writes.map((name) =>
      vi.spyOn(cache, name as "markSynced").mockImplementation(() => {
        throw new Error("disk full");
      }),
    );
    return () => {
      for (const spy of spies) spy.mockRestore();
    };
  }

  it("is told until a pass succeeds", async () => {
    const { sync } = await synced();
    expect(sync.failureUnrecorded()).toBe(false);
    const repair = breakWrites();
    await sync.check();
    expect(cached("a").lastError).toBeUndefined();
    expect(sync.failureUnrecorded()).toBe(true);

    repair();
    await later(MINUTE);
    await sync.check();
    expect(sync.status().state).toBe("ok");
    expect(sync.failureUnrecorded()).toBe(false);
  });

  it("is told until a later failure is recorded", async () => {
    const { server, sync } = await synced();
    const repair = breakWrites();
    await sync.check();
    repair();
    server.client.listCalendars.mockRejectedValueOnce(offline());
    await later(MINUTE);
    await sync.check();
    expect(cached("a").lastError).toBeDefined();
    expect(cached("b").lastError).toBeDefined();
    expect(sync.failureUnrecorded()).toBe(false);
  });

  it("is still told while the calendar it concerns is held back", async () => {
    const { server, sync } = await synced();
    server.put("a", "new");
    server.client.syncChanges.mockRejectedValueOnce(httpError(503, HOUR));
    vi.spyOn(cache, "recordError").mockImplementation(() => {
      throw new Error("disk full");
    });
    await sync.check();
    vi.mocked(cache.recordError).mockRestore();

    // This pass skips "a" and syncs the rest.
    await later(MINUTE);
    await sync.check();
    expect(cached("a").lastError).toBeUndefined();
    expect(sync.failureUnrecorded()).toBe(true);
  });

  it("is not told of one that is recorded", async () => {
    const { server, sync } = await synced();
    server.client.listCalendars.mockRejectedValueOnce(offline());
    await sync.check();
    expect(sync.status().state).toBe("error");
    expect(sync.failureUnrecorded()).toBe(false);
  });
});

describe("a listing without a calendar", () => {
  it.each([
    ["nothing", []],
    ["only subscriptions", ["sub"]],
  ])("that names %s fails the pass and keeps the cache", async (_, names) => {
    const server = fakeICloud("work", "home");
    server.put("work", "a");
    const passes: unknown[] = [];
    const sync = createSync({
      client: server.client,
      cache,
      mode: "manual",
      onPass: (r) => passes.push(r),
    });
    await sync.check();
    const synced = sync.status().lastSuccessfulSyncAt;
    const before = cache.calendars();
    const etags = cache.etags(id("work"));

    const list = server.client.listCalendars.getMockImplementation();
    const other = fakeICloud(...names);
    server.client.listCalendars.mockImplementation(
      other.client.listCalendars.getMockImplementation() as NonNullable<
        typeof list
      >,
    );
    await vi.advanceTimersByTimeAsync(HOUR);
    await sync.check();

    expect(sync.status()).toMatchObject({
      state: "error",
      lastSuccessfulSyncAt: synced,
    });
    expect(passes.at(-1)).toEqual({
      succeeded: false,
      loggedIn: true,
      authFailed: false,
    });
    const after = cache.calendars();
    expect(after).toEqual(
      before.map((c) => ({ ...c, lastError: expect.any(String) })),
    );
    expect(after[0]?.lastError).not.toContain(ACCOUNT);
    expect(after[0]?.lastError).not.toContain("://");
    expect(cache.etags(id("work"))).toEqual(etags);
    // The normal backoff: a minute, then two.
    await expectWait(server, sync, MINUTE);
    await expectWait(server, sync, 2 * MINUTE);
  });

  it("clears auth_failed, as the login worked", async () => {
    const server = fakeICloud();
    server.client.listCalendars.mockRejectedValueOnce(httpError(401));
    const sync = createSync({ client: server.client, cache, mode: "manual" });
    await sync.check();
    await vi.advanceTimersByTimeAsync(2 * HOUR);
    await sync.check();
    expect(sync.status().state).toBe("error");
  });

  it("still removes one calendar missing from a listing", async () => {
    const server = fakeICloud("work", "home");
    const sync = createSync({ client: server.client, cache, mode: "manual" });
    await sync.check();
    server.calendars.delete("home");
    await vi.advanceTimersByTimeAsync(HOUR);
    await sync.check();
    expect(cache.calendars().map((c) => c.id)).toEqual([id("work")]);
    expect(sync.status().state).toBe("ok");
  });
});

describe("backoff", () => {
  it("doubles up to 30 minutes and is reset by success", async () => {
    const { server, sync } = await synced();
    const works = server.client.listCalendars.getMockImplementation();
    server.client.listCalendars.mockRejectedValue(offline());
    await sync.check();
    for (const minutes of [1, 2, 4, 8, 16, 30, 30]) {
      await expectWait(server, sync, minutes * MINUTE);
    }
    server.client.listCalendars.mockImplementation(works as never);
    await expectWait(server, sync, 30 * MINUTE);
    server.client.listCalendars.mockRejectedValue(offline());
    await later(MINUTE);
    await sync.check();
    await expectWait(server, sync, MINUTE);
  });

  it.each([
    ["as given", 7 * MINUTE, 7 * MINUTE],
    ["at least a minute", 0, MINUTE],
    ["at most a day", 1e15, 24 * HOUR],
  ])("follows Retry-After %s", async (_, retryAfter, wait) => {
    const { server, sync } = await synced();
    server.client.listCalendars.mockRejectedValue(httpError(429, retryAfter));
    await sync.check();
    await expectWait(server, sync, wait);
  });
});

describe("a rejected password", () => {
  it("is auth_failed and retried hourly until a login works", async () => {
    const { server, sync } = await synced();
    const works = server.client.listCalendars.getMockImplementation();
    server.client.listCalendars.mockRejectedValue(httpError(401));
    await sync.check();
    expect(sync.status().state).toBe("auth_failed");
    expect(cached("a").lastError).toMatch(/401/);
    expect(names("a")).toEqual(["one"]);
    await expectWait(server, sync, HOUR);

    // A retry that gets no answer says nothing about the password.
    server.client.listCalendars.mockRejectedValue(offline());
    await expectWait(server, sync, HOUR);
    expect(sync.status().state).toBe("auth_failed");

    server.client.listCalendars.mockImplementation(works as never);
    await expectWait(server, sync, HOUR);
    expect(sync.status().state).toBe("ok");
    expect(cached("a").lastError).toBeUndefined();
  });

  it("is recognised during discovery", async () => {
    const server = fakeICloud("a");
    server.client.discover.mockRejectedValue(httpError(401));
    const sync = setup(server);
    await sync.check();
    expect(sync.status().state).toBe("auth_failed");
  });

  it("is recognised in the middle of a pass", async () => {
    const { server, sync } = await synced();
    server.put("a", "new");
    server.client.syncChanges.mockRejectedValueOnce(httpError(401));
    await sync.check();
    expect(sync.status().state).toBe("auth_failed");
    expect(cached("b").lastError).toMatch(/401/);
  });
});

describe("manual mode", () => {
  it("syncs at start and then only when asked", async () => {
    const server = fakeICloud("a");
    const sync = setup(server);
    sync.start();
    await later(48 * HOUR);
    expect(server.client.listCalendars).toHaveBeenCalledOnce();
    await sync.check();
    expect(server.client.listCalendars).toHaveBeenCalledTimes(2);
  });

  it("does not check at start right after a check", async () => {
    const server = fakeICloud("a");
    const sync = setup(server);
    await sync.check();
    sync.start();
    await later(48 * HOUR);
    expect(server.client.listCalendars).toHaveBeenCalledOnce();
  });

  it("checks at most once a minute, counted from the start", async () => {
    const server = fakeICloud("a");
    const list = server.client.listCalendars.getMockImplementation();
    server.client.listCalendars.mockImplementationOnce(async (url) => {
      await new Promise((r) => setTimeout(r, 50 * SECOND));
      return list?.(url) as ReturnType<CalDavClient["listCalendars"]>;
    });
    const sync = setup(server);
    const first = sync.check();
    await later(50 * SECOND);
    await first;
    await expectWait(server, sync, 10 * SECOND);
  });

  it("gives simultaneous callers one check", async () => {
    const server = fakeICloud("a");
    const sync = setup(server);
    sync.start();
    const first = sync.check();
    expect(sync.check()).toBe(first);
    await first;
    expect(server.client.listCalendars).toHaveBeenCalledOnce();
  });
});

describe("auto mode", () => {
  it.each([
    [0, 4.5],
    [0.5, 5],
    [1, 5.5],
  ])("checks again with jitter %s after %s minutes", async (random, min) => {
    const server = fakeICloud("a");
    const sync = setup(server, "auto", () => random);
    sync.start();
    await later(min * MINUTE - 1);
    expect(server.client.listCalendars).toHaveBeenCalledOnce();
    await later(1);
    expect(server.client.listCalendars).toHaveBeenCalledTimes(2);
    await later(min * MINUTE);
    expect(server.client.listCalendars).toHaveBeenCalledTimes(3);
  });

  it("waits out a backoff, then resumes the schedule", async () => {
    const server = fakeICloud("a");
    server.client.listCalendars.mockRejectedValueOnce(httpError(429, HOUR));
    const sync = setup(server, "auto");
    sync.start();
    await later(HOUR - 1);
    expect(server.client.listCalendars).toHaveBeenCalledOnce();
    await later(1);
    expect(server.client.listCalendars).toHaveBeenCalledTimes(2);
    await later(5 * MINUTE);
    expect(server.client.listCalendars).toHaveBeenCalledTimes(3);
  });

  it("started right after a check, waits out the rest of the minute", async () => {
    const server = fakeICloud("a");
    const sync = setup(server, "auto");
    await sync.check();
    await later(5 * SECOND);
    sync.start();
    await later(55 * SECOND - 1);
    expect(server.client.listCalendars).toHaveBeenCalledOnce();
    await later(1);
    expect(server.client.listCalendars).toHaveBeenCalledTimes(2);
    await later(5 * MINUTE);
    expect(server.client.listCalendars).toHaveBeenCalledTimes(3);
  });

  it.each([
    ["a rejected password", httpError(401), HOUR],
    ["a 429 with Retry-After", httpError(429, 2 * HOUR), 2 * HOUR],
  ])("started after %s, waits out the backoff", async (_, error, wait) => {
    const server = fakeICloud("a");
    server.client.listCalendars.mockRejectedValueOnce(error);
    const sync = setup(server, "auto");
    await sync.check();
    await later(5 * SECOND);
    sync.start();
    await later(wait - 5 * SECOND - 1);
    expect(server.client.listCalendars).toHaveBeenCalledOnce();
    await later(1);
    expect(server.client.listCalendars).toHaveBeenCalledTimes(2);
  });
});

describe("stop", () => {
  it("cancels the schedule and ignores later checks", async () => {
    const server = fakeICloud("a");
    const sync = setup(server, "auto");
    sync.start();
    await later(0);
    await sync.stop();
    await later(24 * HOUR);
    await sync.check();
    expect(server.client.listCalendars).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["listCalendars", "syncChanges", "fetchResources"] as const)(
    "writes and requests nothing more after a pending %s",
    async (method) => {
      const server = fakeICloud("a", "b");
      server.put("a", "one");
      server.put("b", "two");
      let release = () => {};
      const real = server.client[method].getMockImplementation() as (
        ...args: unknown[]
      ) => Promise<never>;
      server.client[method].mockImplementationOnce((async (
        ...args: unknown[]
      ) => {
        await new Promise<void>((r) => {
          release = r;
        });
        return real(...args);
      }) as never);
      const sync = setup(server, "auto");
      sync.start();
      await later(0);
      const requests = server.requests();
      const writes = [
        vi.spyOn(cache, "syncCalendars"),
        vi.spyOn(cache, "applySync"),
        vi.spyOn(cache, "markSynced"),
        vi.spyOn(cache, "recordError"),
      ];

      const stopped = sync.stop();
      release();
      await stopped;

      expect(server.requests()).toBe(requests);
      for (const write of writes) expect(write).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
      expect(logged).toEqual([]);
    },
  );

  it("ignores a request that fails after the stop", async () => {
    const server = fakeICloud("a");
    let fail = (_: Error) => {};
    server.client.listCalendars.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          fail = reject;
        }),
    );
    const sync = setup(server);
    const check = sync.check();
    await later(0);
    const stopped = sync.stop();
    fail(offline());
    await Promise.all([check, stopped]);
    expect(logged).toEqual([]);
  });
});

describe("onPass", () => {
  const run = async (server: ReturnType<typeof fakeICloud>) => {
    const passed = vi.fn();
    const sync = createSync({
      client: server.client,
      cache,
      mode: "manual",
      onPass: passed,
    });
    await sync.check();
    return { sync, passed };
  };
  const result = (
    succeeded: boolean,
    loggedIn: boolean,
    authFailed = false,
  ) => ({
    succeeded,
    loggedIn,
    authFailed,
  });

  it("tells whether the login worked and every calendar did", async () => {
    const server = fakeICloud("a");
    expect((await run(server)).passed).toHaveBeenCalledExactlyOnceWith(
      result(true, true),
    );
  });

  it.each([
    ["offline", offline(), result(false, false)],
    ["rejected", httpError(401), result(false, false, true)],
  ])("is called after a pass that was %s", async (_, error, want) => {
    const server = fakeICloud("a");
    server.client.listCalendars.mockRejectedValueOnce(error);
    expect((await run(server)).passed).toHaveBeenCalledExactlyOnceWith(want);
  });

  it("is told of a calendar that failed on its own", async () => {
    const server = fakeICloud("a");
    server.client.listEtags.mockRejectedValueOnce(entryError(500));
    expect((await run(server)).passed).toHaveBeenCalledExactlyOnceWith(
      result(false, true),
    );
  });

  it("is not called once stop() has been", async () => {
    const server = fakeICloud("a");
    const passed = vi.fn();
    const sync = createSync({
      client: server.client,
      cache,
      mode: "manual",
      onPass: passed,
    });
    const check = sync.check();
    await sync.stop();
    await check;
    expect(passed).not.toHaveBeenCalled();
  });

  it("cannot disturb the sync by throwing", async () => {
    const server = fakeICloud("a");
    const sync = createSync({
      client: server.client,
      cache,
      mode: "auto",
      onPass: () => {
        throw new Error("synthetic");
      },
    });
    sync.start();
    await expect(sync.check()).resolves.toBeUndefined();
    expect(sync.status().state).toBe("ok");
    await later(6 * MINUTE);
    expect(server.client.listCalendars).toHaveBeenCalledTimes(2);
    await sync.stop();
  });
});
