import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CalendarInfo } from "../caldav/client.js";
import { type Cache, openCache, type SyncBatch } from "./cache.js";

let dir: string;
let path: string;
let open: Cache[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cache-test-"));
  path = join(dir, "cache.db");
  open = [];
});

afterEach(() => {
  for (const c of open) c.close();
  rmSync(dir, { recursive: true, force: true });
});

function opened(): Cache {
  const c = openCache(path);
  open.push(c);
  return c;
}

function reopened(cache: Cache): Cache {
  cache.close();
  open = open.filter((c) => c !== cache);
  return opened();
}

const info = (id: string, extra: Partial<CalendarInfo> = {}): CalendarInfo => ({
  id,
  url: `https://caldav.example.test${id}`,
  name: `Name of ${id}`,
  color: "#112233",
  ctag: "listed-ctag",
  syncToken: "listed-token",
  kind: "calendar",
  feedUrl: undefined,
  ...extra,
});

const res = (name: string, etag = "e1", calendar = "/a/") => ({
  href: `${calendar}${name}.ics`,
  etag,
  ics: `BEGIN:VCALENDAR\r\nX-SYNTHETIC:${name} ${etag}\r\nEND:VCALENDAR\r\n`,
  uid: `uid-${name}`,
});

const batch = (extra: Partial<SyncBatch> = {}): SyncBatch => ({
  upserts: [],
  deletes: [],
  syncToken: "t1",
  ctag: "c1",
  syncedAt: 1000,
  full: false,
  ...extra,
});

const hrefs = (cache: Cache, id = "/a/") => cache.etags(id).map((r) => r.href);

/** A cache with calendar /a/ holding resources one and two. */
function seeded(): Cache {
  const cache = opened();
  cache.syncCalendars([info("/a/")]);
  cache.applySync("/a/", batch({ upserts: [res("one"), res("two")] }));
  return cache;
}

describe("syncCalendars", () => {
  it("adds calendars without recording the listed ctag or sync token", () => {
    const cache = opened();
    cache.syncCalendars([
      info("/b/", { kind: "subscription", color: undefined }),
      info("/a/"),
    ]);
    expect(cache.calendars()).toStrictEqual([
      {
        id: "/a/",
        kind: "calendar",
        name: "Name of /a/",
        color: "#112233",
        ctag: undefined,
        syncToken: undefined,
        lastSyncedAt: undefined,
        lastError: undefined,
      },
      {
        id: "/b/",
        kind: "subscription",
        name: "Name of /b/",
        color: undefined,
        ctag: undefined,
        syncToken: undefined,
        lastSyncedAt: undefined,
        lastError: undefined,
      },
    ]);
  });

  it("keeps resources and sync state across a rename", () => {
    const cache = seeded();
    cache.recordError("/a/", "boom");
    cache.syncCalendars([
      info("/a/", { name: "Renamed", color: undefined, ctag: "c9" }),
    ]);
    expect(cache.calendars()[0]).toMatchObject({
      name: "Renamed",
      color: undefined,
      ctag: "c1",
      syncToken: "t1",
      lastSyncedAt: 1000,
      lastError: "boom",
    });
    expect(hrefs(cache)).toEqual(["/a/one.ics", "/a/two.ics"]);
  });

  it("removes calendars no longer listed, with their resources", () => {
    const cache = seeded();
    cache.syncCalendars([info("/b/")]);
    expect(cache.calendars().map((c) => c.id)).toEqual(["/b/"]);
    expect(cache.resources(["/a/"])).toEqual([]);
    cache.syncCalendars([info("/a/"), info("/b/")]);
    expect(hrefs(cache)).toEqual([]);
  });

  it("never writes the feed URL to disk", () => {
    const cache = opened();
    cache.syncCalendars([
      info("/a/", {
        kind: "subscription",
        feedUrl: "webcal://feeds.example.test/SECRETMARKER",
      }),
    ]);
    for (const file of readdirSync(dir)) {
      expect(readFileSync(join(dir, file)).includes("SECRETMARKER")).toBe(
        false,
      );
    }
  });
});

describe("applySync", () => {
  it("stores resources, token, ctag and time", () => {
    const cache = seeded();
    expect(cache.calendars()[0]).toMatchObject({
      ctag: "c1",
      syncToken: "t1",
      lastSyncedAt: 1000,
    });
    expect(cache.resources(["/a/"])).toStrictEqual([
      { calendarId: "/a/", ...res("one") },
      { calendarId: "/a/", ...res("two") },
    ]);
  });

  it("applies incremental upserts and deletes", () => {
    const cache = seeded();
    const { uid: _, ...noUid } = res("three");
    cache.applySync(
      "/a/",
      batch({
        upserts: [res("one", "e2"), noUid],
        deletes: ["/a/two.ics", "/a/never-stored.ics"],
        syncToken: "t2",
        ctag: "c2",
        syncedAt: 2000,
      }),
    );
    expect(cache.etags("/a/")).toStrictEqual([
      { href: "/a/one.ics", etag: "e2" },
      { href: "/a/three.ics", etag: "e1" },
    ]);
    expect(cache.resources(["/a/"])[0]?.ics).toBe(res("one", "e2").ics);
    expect(cache.resources(["/a/"])[1]?.uid).toBeUndefined();
    expect(cache.calendars()[0]).toMatchObject({
      ctag: "c2",
      syncToken: "t2",
      lastSyncedAt: 2000,
    });
  });

  it("removes unlisted resources on a full sync, in that calendar only", () => {
    const cache = seeded();
    cache.syncCalendars([info("/a/"), info("/b/")]);
    cache.applySync("/b/", batch({ upserts: [res("other", "e1", "/b/")] }));
    cache.applySync("/a/", batch({ upserts: [res("two")], full: true }));
    expect(hrefs(cache)).toEqual(["/a/two.ics"]);
    expect(hrefs(cache, "/b/")).toEqual(["/b/other.ics"]);

    cache.applySync("/a/", batch({ full: true }));
    expect(hrefs(cache)).toEqual([]);
  });

  it("changes nothing if any part fails", () => {
    const cache = seeded();
    cache.recordError("/a/", "earlier");
    const before = [cache.calendars(), cache.resources(["/a/"])];
    const bad = { ...res("bad"), ics: null as unknown as string };
    for (const full of [false, true]) {
      expect(() =>
        cache.applySync(
          "/a/",
          batch({
            upserts: [res("three"), bad],
            deletes: ["/a/one.ics"],
            syncToken: "t2",
            ctag: "c2",
            syncedAt: 2000,
            full,
          }),
        ),
      ).toThrow();
      expect([cache.calendars(), cache.resources(["/a/"])]).toStrictEqual(
        before,
      );
    }
    // The failed transaction was closed.
    cache.applySync("/a/", batch({ upserts: [res("three")] }));
    expect(hrefs(cache)).toHaveLength(3);
  });

  it("keeps the calendar unfinished on an intermediate step", () => {
    const cache = seeded();
    cache.recordError("/a/", "earlier");
    cache.applySync(
      "/a/",
      batch({
        upserts: [res("three")],
        syncToken: "t2",
        ctag: undefined,
        syncedAt: undefined,
      }),
    );
    expect(cache.calendars()[0]).toMatchObject({
      ctag: undefined,
      syncToken: "t2",
      lastSyncedAt: 1000,
      lastError: "earlier",
    });
    expect(hrefs(cache)).toHaveLength(3);
  });

  it("throws for an unknown calendar, even with nothing to store", () => {
    const cache = opened();
    expect(() => cache.applySync("/nope/", batch())).toThrow(/unknown/i);
    expect(() =>
      cache.applySync("/nope/", batch({ upserts: [res("one")] })),
    ).toThrow(/unknown/i);
    expect(cache.resources(["/nope/"])).toEqual([]);
  });
});

describe("sync state", () => {
  it("records an error without touching the time or data", () => {
    const cache = seeded();
    cache.recordError("/a/", "HTTP 503");
    expect(cache.calendars()[0]).toMatchObject({
      lastError: "HTTP 503",
      lastSyncedAt: 1000,
      ctag: "c1",
      syncToken: "t1",
    });
    expect(hrefs(cache)).toHaveLength(2);
  });

  it("clears the error on a successful sync", () => {
    const cache = seeded();
    cache.recordError("/a/", "HTTP 503");
    cache.applySync("/a/", batch({ syncedAt: 2000 }));
    expect(cache.calendars()[0]?.lastError).toBeUndefined();
  });

  it("advances only the time when nothing changed", () => {
    const cache = seeded();
    cache.recordError("/a/", "HTTP 503");
    cache.markSynced("/a/", 3000);
    expect(cache.calendars()[0]).toMatchObject({
      lastSyncedAt: 3000,
      lastError: undefined,
      ctag: "c1",
      syncToken: "t1",
    });
    expect(hrefs(cache)).toHaveLength(2);
  });

  it("throws for an unknown calendar", () => {
    const cache = opened();
    expect(() => cache.markSynced("/nope/", 1)).toThrow(/unknown/i);
    expect(() => cache.recordError("/nope/", "x")).toThrow(/unknown/i);
  });
});

describe("resources", () => {
  it("returns only the calendars asked for", () => {
    const cache = seeded();
    cache.syncCalendars([info("/a/"), info("/b/")]);
    cache.applySync("/b/", batch({ upserts: [res("other", "e1", "/b/")] }));
    expect(cache.resources([])).toEqual([]);
    expect(cache.resources(["/b/"]).map((r) => r.href)).toEqual([
      "/b/other.ics",
    ]);
    expect(cache.resources(["/a/", "/b/"])).toHaveLength(3);
  });

  // node:sqlite on Node 22 ends a TEXT value at the first NUL when reading.
  it("returns ics with a NUL character whole", () => {
    const cache = seeded();
    const ics =
      "BEGIN:VCALENDAR\r\nSUMMARY:Caf\u00e9\0 \u{1F4C5}\r\nEND:VCALENDAR\r\n";
    cache.applySync("/a/", batch({ upserts: [{ ...res("nul"), ics }] }));
    expect(reopened(cache).resources(["/a/"])[0]?.ics).toBe(ics);
  });
});

describe("the database file", () => {
  it("keeps data across a reopen", () => {
    const cache = reopened(seeded());
    expect(cache.calendars()[0]).toMatchObject({ syncToken: "t1" });
    expect(hrefs(cache)).toHaveLength(2);
  });

  it("is rebuilt empty if the schema version differs", () => {
    const cache = seeded();
    cache.close();
    open = [];
    const db = new DatabaseSync(path);
    db.exec(
      "PRAGMA user_version = 999; CREATE TABLE stray (x); CREATE VIEW v AS SELECT 1",
    );
    db.close();

    const rebuilt = opened();
    expect(rebuilt.calendars()).toEqual([]);
    rebuilt.syncCalendars([info("/a/")]);
    expect(hrefs(rebuilt)).toEqual([]);

    const check = new DatabaseSync(path);
    expect(
      check
        .prepare("SELECT name FROM sqlite_schema WHERE name IN ('stray', 'v')")
        .all(),
    ).toEqual([]);
    check.close();
  });

  it("is readable only by its owner, side files included", () => {
    seeded();
    const files = readdirSync(dir).sort();
    expect(files).toEqual(["cache.db", "cache.db-shm", "cache.db-wal"]);
    for (const file of files) {
      expect(statSync(join(dir, file)).mode & 0o777).toBe(0o600);
    }
  });

  it("tightens files that already exist", () => {
    for (const file of [path, `${path}-wal`]) {
      writeFileSync(file, "");
      chmodSync(file, 0o644);
    }
    seeded();
    for (const file of readdirSync(dir)) {
      expect(statSync(join(dir, file)).mode & 0o777).toBe(0o600);
    }
  });
});
