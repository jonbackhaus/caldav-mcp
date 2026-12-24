/**
 * The paging rules, driven by a real createSync with a fake iCloud. Nothing
 * here touches the network: the pager gets a fake fetch.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Cache, openCache } from "../cache/cache.js";
import {
  type CalDavClient,
  CalDavError,
  type CalendarInfo,
} from "../caldav/client.js";
import type { LogEntry } from "../log.js";
import { createSync } from "../sync/sync.js";
import { createPager, type Pager } from "./pager.js";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const SECRET = "synthetic-secret-uuid";
const URL_OK = `https://hc.example/${SECRET}`;
const URL_FAIL = `${URL_OK}/fail`;

let dir: string;
let cache: Cache;
let logs: LogEntry[];
let pager: Pager;

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse("2026-12-24T12:00:00Z") });
  dir = mkdtempSync(join(tmpdir(), "pager-test-"));
  cache = openCache(join(dir, "cache.db"));
  logs = [];
});

afterEach(() => {
  pager.stop();
  cache.close();
  rmSync(dir, { recursive: true, force: true });
  vi.useRealTimers();
});

const later = (ms: number) => vi.advanceTimersByTimeAsync(ms);

const httpError = (status: number) =>
  new CalDavError(`HTTP ${status}`, status, undefined, false, true);

/** Two calendars with nothing in them. */
function fakeICloud() {
  const calendar = (name: string): CalendarInfo => ({
    id: `/1/${name}/`,
    url: `https://caldav.icloud.com/1/${name}/`,
    name,
    color: undefined,
    ctag: "c",
    syncToken: "t",
    kind: "calendar",
    feedUrl: undefined,
  });
  return {
    discover: vi.fn<CalDavClient["discover"]>(async () => "home"),
    listCalendars: vi.fn<CalDavClient["listCalendars"]>(async () => [
      calendar("a"),
      calendar("b"),
    ]),
    syncChanges: vi.fn<CalDavClient["syncChanges"]>(async () => ({
      tokenRejected: false,
      changed: [],
      deleted: [],
      token: "t",
      truncated: false,
    })),
    listEtags: vi.fn<CalDavClient["listEtags"]>(async () => []),
    fetchResources: vi.fn<CalDavClient["fetchResources"]>(async () => ({
      resources: [],
      missing: [],
    })),
  };
}

type Answer = () => Promise<Response>;
const reply =
  (body: string, status = 200): Answer =>
  async () =>
    new Response(body, { status });
const down: Answer = async () => {
  throw new TypeError(`fetch failed for ${URL_OK}`);
};
/** Never answers, but gives up when aborted, as fetch does. */
const hang = (init?: RequestInit) =>
  new Promise<Response>((_, reject) => {
    init?.signal?.addEventListener("abort", () =>
      reject(new DOMException(`aborted ${URL_OK}`, "AbortError")),
    );
  });

function fakeHealthchecks() {
  const sent: { url: string; init: RequestInit | undefined }[] = [];
  const server = {
    answer: reply("OK") as Answer | typeof hang,
    sent,
    urls: () => sent.map((s) => s.url),
    fetch: (async (input, init) => {
      sent.push({ url: String(input), init });
      return server.answer(init);
    }) as typeof fetch,
  };
  return server;
}

function setup(mode: "auto" | "manual" = "auto", url = URL_OK) {
  const icloud = fakeICloud();
  const hc = fakeHealthchecks();
  pager = createPager({
    url,
    mode,
    log: (e) => void logs.push(e),
    fetch: hc.fetch,
  });
  const sync = createSync({
    client: icloud,
    cache,
    mode,
    onPass: pager.passed,
  });
  /** A pass of its own, past the floor and any backoff; pings get to settle. */
  const pass = async (wait = 2 * HOUR) => {
    await later(wait);
    await sync.check();
    await later(0);
  };
  const failCalendar = () =>
    icloud.listEtags.mockImplementation(async (u) => {
      if (u.endsWith("/a/")) throw httpError(403);
      return [];
    });
  return { icloud, hc, sync, pass, failCalendar };
}

describe("auto mode", () => {
  it("pings success after every pass in which all succeeded", async () => {
    const { hc, pass } = setup();
    await pass();
    await pass();
    expect(hc.urls()).toEqual([URL_OK, URL_OK]);
  });

  it("is silent when a calendar failed", async () => {
    const { hc, pass, failCalendar } = setup();
    failCalendar();
    await pass();
    expect(hc.sent).toEqual([]);
  });

  it.each([
    ["no response", new CalDavError("offline")],
    ["a 503", httpError(503)],
    ["a 429", httpError(429)],
  ])("is silent after %s", async (_, error) => {
    const { icloud, hc, pass } = setup();
    icloud.listCalendars.mockRejectedValue(error);
    await pass();
    expect(hc.sent).toEqual([]);
  });

  it("pings /fail after a pass that ends in auth_failed", async () => {
    const { icloud, hc, pass } = setup();
    icloud.listCalendars.mockRejectedValue(httpError(401));
    await pass();
    await pass();
    expect(hc.urls()).toEqual([URL_FAIL, URL_FAIL]);
  });

  it("pings /fail for a 401 in the middle of a pass", async () => {
    const { icloud, hc, pass } = setup();
    icloud.listEtags.mockRejectedValue(httpError(401));
    await pass();
    expect(hc.urls()).toEqual([URL_FAIL]);
  });
});

describe("manual mode", () => {
  it("pings success once per start, not after every pass", async () => {
    const { hc, pass } = setup("manual");
    await pass();
    await pass();
    expect(hc.urls()).toEqual([URL_OK]);
  });

  it("pings /fail, then success once when a login works again", async () => {
    const { icloud, hc, pass } = setup("manual");
    await pass();
    icloud.listCalendars.mockRejectedValueOnce(httpError(401));
    await pass();
    await pass();
    await pass();
    expect(hc.urls()).toEqual([URL_OK, URL_FAIL, URL_OK]);
  });

  it.each([
    ["no response", new CalDavError("offline")],
    ["a 503", httpError(503)],
    ["a 429", httpError(429)],
  ])("sends no success for %s before a login", async (_, error) => {
    const { icloud, hc, pass } = setup("manual");
    icloud.listCalendars.mockRejectedValueOnce(error);
    await pass();
    expect(hc.sent).toEqual([]);
    await pass();
    expect(hc.urls()).toEqual([URL_OK]);
  });

  it("does not clear an alert on a pass that proves no login", async () => {
    const { icloud, hc, pass } = setup("manual");
    icloud.listCalendars.mockRejectedValueOnce(httpError(401));
    await pass();
    icloud.listCalendars.mockRejectedValueOnce(new CalDavError("offline"));
    await pass();
    // Still auth_failed, so /fail again; never success.
    expect(hc.urls()).toEqual([URL_FAIL, URL_FAIL]);
  });

  it.each([
    ["one calendar then failed", httpError(403)],
    ["the pass then ended in a 429", httpError(429)],
  ])("counts a login that worked, though %s", async (_, error) => {
    const { icloud, hc, pass } = setup("manual");
    icloud.listEtags.mockRejectedValueOnce(error);
    await pass();
    expect(hc.urls()).toEqual([URL_OK]);
  });
});

describe("delivery", () => {
  it("builds /fail so that a query and a trailing slash survive", async () => {
    const { icloud, hc, pass } = setup("auto", `${URL_OK}/?k=v`);
    icloud.listCalendars.mockRejectedValueOnce(httpError(401));
    await pass();
    await pass();
    expect(hc.urls()).toEqual([`${URL_FAIL}?k=v`, `${URL_OK}/?k=v`]);
  });

  it("sends no body or credential, and refuses redirects", async () => {
    const { hc, pass } = setup();
    await pass();
    expect(Object.keys(hc.sent[0]?.init ?? {}).sort()).toEqual([
      "redirect",
      "signal",
    ]);
    expect(hc.sent[0]?.init?.redirect).toBe("manual");
  });

  it.each([
    ["an unknown check", reply("OK (not found)"), "check not found"],
    ["a rate limit", reply("OK (rate limited)"), "rate limited"],
    ["some other page", reply("<html>"), "unexpected body"],
    ["a redirect", reply("", 302), "unexpected status"],
    ["an HTTP 500", reply("OK", 500), "unexpected status"],
  ])("counts %s as a failed ping, and logs it", async (_, answer, reason) => {
    const { hc, pass } = setup("manual");
    hc.answer = answer;
    await pass();
    await later(MINUTE);
    expect(hc.sent).toHaveLength(3);
    expect(logs.filter((e) => e.msg === "ping failed")).toHaveLength(3);
    expect(logs[0]).toMatchObject({ level: "error", reason });
    // Owed, so sent again after a later pass, though manual has no new ping.
    hc.answer = reply("OK");
    await pass();
    await pass();
    expect(hc.sent).toHaveLength(4);
  });

  it("accepts 201", async () => {
    const { hc, pass } = setup("manual");
    hc.answer = reply("Created", 201);
    await pass();
    await later(MINUTE);
    expect(hc.sent).toHaveLength(1);
  });

  it("tries again after a short delay", async () => {
    const { hc, pass } = setup("manual");
    hc.answer = down;
    await pass();
    expect(hc.sent).toHaveLength(1);
    hc.answer = reply("OK");
    await later(5 * SECOND);
    expect(hc.sent).toHaveLength(2);
    await later(HOUR);
    expect(hc.sent).toHaveLength(2);
  });

  it("gives up on an answer after 10 s", async () => {
    const { hc, pass } = setup("manual");
    hc.answer = hang;
    await pass();
    await later(10 * SECOND - 1);
    expect(logs).toEqual([]);
    await later(1);
    expect(logs).toEqual([
      {
        level: "error",
        msg: "ping failed",
        signal: "success",
        error: "AbortError",
      },
    ]);
  });

  it("does not overlap a slow success with a newer /fail", async () => {
    const hc = fakeHealthchecks();
    const answers: (() => void)[] = [];
    hc.answer = () =>
      new Promise<Response>((done) =>
        answers.push(() => done(new Response("OK"))),
      );
    pager = createPager({
      url: URL_OK,
      mode: "auto",
      log: () => {},
      fetch: hc.fetch,
    });
    pager.passed({ succeeded: true, loggedIn: true, authFailed: false });
    pager.passed({ succeeded: false, loggedIn: false, authFailed: true });
    await later(SECOND);
    expect(hc.urls()).toEqual([URL_OK]);
    answers[0]?.();
    await later(0);
    expect(hc.urls()).toEqual([URL_OK, URL_FAIL]);
  });

  it("drops an old success for a /fail that comes while it waits", async () => {
    const { icloud, hc, pass } = setup();
    hc.answer = down;
    await pass();
    await later(MINUTE);
    hc.sent.length = 0;
    hc.answer = reply("OK");
    icloud.listCalendars.mockRejectedValue(httpError(401));
    await pass();
    expect(hc.urls()).toEqual([URL_FAIL]);
  });

  it("does not deliver a success after a later pass failed", async () => {
    const { icloud, hc, pass } = setup();
    hc.answer = down;
    await pass();
    icloud.listCalendars.mockRejectedValue(new CalDavError("offline"));
    await later(MINUTE);
    hc.sent.length = 0;
    hc.answer = reply("OK");
    await pass();
    await later(HOUR);
    expect(hc.sent).toEqual([]);
  });

  it("keeps an undelivered /fail through passes that say nothing", async () => {
    const { icloud, hc, pass, failCalendar } = setup();
    hc.answer = down;
    icloud.listCalendars.mockRejectedValueOnce(httpError(401));
    await pass();
    await later(MINUTE);
    hc.sent.length = 0;
    hc.answer = reply("OK");
    failCalendar();
    await pass();
    expect(hc.urls()).toEqual([URL_FAIL]);
  });

  it("never holds up a sync, and stop() ends it", async () => {
    const { hc, sync, pass } = setup();
    hc.answer = hang;
    await pass();
    await pass();
    expect(sync.status().state).toBe("ok");
    pager.stop();
    await later(HOUR);
    expect(vi.getTimerCount()).toBe(0);
    const before = hc.sent.length;
    await pass();
    expect(hc.sent).toHaveLength(before);
    expect(hc.sent.at(-1)?.init?.signal?.aborted).toBe(true);
  });

  it.each([
    ["the network is down", down],
    ["the check is unknown", reply(`OK (not found) ${URL_OK}`)],
  ])("never logs the URL when %s", async (_, answer) => {
    const { hc, pass } = setup();
    hc.answer = answer;
    await pass();
    await later(MINUTE);
    expect(logs.length).toBeGreaterThan(0);
    expect(JSON.stringify(logs)).not.toContain(SECRET);
    expect(JSON.stringify(logs)).not.toContain("hc.example");
  });
});

describe("an owed /fail", () => {
  const SLOW = 5 * MINUTE;

  /** Ends with three failed attempts at /fail and nothing else to come. */
  async function owing(mode: "auto" | "manual") {
    const all = setup(mode);
    all.hc.answer = down;
    all.icloud.listCalendars.mockRejectedValueOnce(httpError(401));
    await all.pass();
    await later(10 * SECOND);
    expect(all.hc.urls()).toEqual([URL_FAIL, URL_FAIL, URL_FAIL]);
    all.hc.sent.length = 0;
    return all;
  }

  it.each(["auto", "manual"] as const)(
    "is tried again every 5 minutes without a pass, in %s mode",
    async (mode) => {
      const { hc } = await owing(mode);
      await later(SLOW - 1);
      expect(hc.sent).toEqual([]);
      await later(1);
      expect(hc.urls()).toEqual([URL_FAIL]);
      await later(10 * SECOND);
      expect(hc.sent).toHaveLength(3);
      hc.sent.length = 0;
      hc.answer = reply("OK");
      await later(SLOW);
      expect(hc.urls()).toEqual([URL_FAIL]);
      await later(HOUR);
      expect(hc.sent).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("keeps one timer however many passes there are", async () => {
    const { icloud, hc, pass } = await owing("manual");
    icloud.listCalendars.mockRejectedValue(httpError(401));
    await pass();
    await pass();
    await later(10 * SECOND);
    expect(vi.getTimerCount()).toBe(1);
    hc.sent.length = 0;
    await later(SLOW + 10 * SECOND);
    // One round, not one for every pass.
    expect(hc.sent).toHaveLength(3);
  });

  it("is dropped by a success, whose timer goes too", async () => {
    const { hc, pass } = await owing("manual");
    hc.answer = reply("OK");
    await pass(2 * HOUR - 10 * SECOND);
    hc.sent.length = 0;
    await later(HOUR);
    expect(hc.sent).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("is not tried once stop() has been called", async () => {
    const { hc } = await owing("manual");
    pager.stop();
    expect(vi.getTimerCount()).toBe(0);
    await later(HOUR);
    expect(hc.sent).toEqual([]);
  });

  it("is never delivered twice at once", async () => {
    const { hc } = await owing("manual");
    hc.answer = hang;
    await later(SLOW);
    pager.passed({ succeeded: false, loggedIn: false, authFailed: true });
    await later(SECOND);
    expect(hc.sent).toHaveLength(1);
  });

  it("leaves no timer for an undelivered success", async () => {
    const { hc, pass } = setup("manual");
    hc.answer = down;
    await pass();
    await later(10 * SECOND);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("no URL", () => {
  it("says once that paging is off, and sends nothing", async () => {
    const send = vi.fn<typeof fetch>();
    pager = createPager({
      url: undefined,
      mode: "auto",
      log: (e) => void logs.push(e),
      fetch: send,
    });
    pager.passed({ succeeded: true, loggedIn: true, authFailed: false });
    pager.passed({ succeeded: false, loggedIn: false, authFailed: true });
    await later(HOUR);
    expect(send).not.toHaveBeenCalled();
    expect(logs).toEqual([
      { level: "warn", msg: expect.stringContaining("paging is off") },
    ]);
  });
});
