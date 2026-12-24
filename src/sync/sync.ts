/**
 * Keeps the cache current with iCloud (ADR-0001 D8). Subscriptions are listed
 * but not synced: their events come from their feeds (D13).
 *
 * Log entries and recorded errors hold no id, name or URL.
 */
import type { Cache, CachedCalendar, SyncBatch } from "../cache/cache.js";
import {
  type CalDavClient,
  CalDavError,
  type CalendarInfo,
  type ResourceRef,
} from "../caldav/client.js";
import { eventUid } from "./uid.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** Auto mode's schedule, give or take half of JITTER. */
const INTERVAL = 5 * MINUTE;
const JITTER = MINUTE;
/** Never check more often than this. */
const FLOOR = MINUTE;
const MAX_BACKOFF = 30 * MINUTE;

export interface SyncStatus {
  state: "starting" | "ok" | "error" | "auth_failed";
  /** The last check in which every calendar succeeded. */
  lastSuccessfulSyncAt: number | undefined;
  /**
   * When a calendar was last reconciled, and how many differences the latest
   * reconcile of each calendar found.
   */
  lastReconcile: { at: number; differences: number } | undefined;
}

/** How a finished pass went. */
export interface PassResult {
  /** Every calendar succeeded. */
  succeeded: boolean;
  /** iCloud accepted the password in this pass, whatever failed after that. */
  loggedIn: boolean;
  /** The password was rejected, and no login has worked since. */
  authFailed: boolean;
}

export interface SyncOptions {
  client: CalDavClient;
  cache: Cache;
  /** `auto` checks on a schedule; `manual` only when check() is called. */
  mode: "auto" | "manual";
  now?: () => number;
  random?: () => number;
  log?: (entry: Record<string, string | number>) => void;
  /** Called after each pass, but not once stop() has been called. */
  onPass?: (result: PassResult) => void;
}

/** What applySync records once the resources are stored. */
type Covers = Pick<SyncBatch, "syncToken" | "ctag" | "syncedAt">;

/** Only CalDavError messages are known to be free of ids and URLs. */
function describe(error: unknown): string {
  if (error instanceof CalDavError) return error.message;
  return `sync failed: ${error instanceof Error ? error.name : "unknown error"}`;
}

/**
 * True if the answer is about the account, so that no calendar should be tried.
 * Any other failure may last on one calendar and must not hold up the rest.
 */
function endsPass(error: unknown): boolean {
  if (!(error instanceof CalDavError) || !error.fromHttp) return false;
  return error.status === 401 || error.status === 429;
}

/** No requests for `ms` after `since`, following `failures` in a row. */
interface Backoff {
  since: number;
  ms: number;
  failures: number;
}

/** Retry-After if given, else doubling from a minute up to 30. */
function backoffAfter(e: unknown, failures: number, since: number): Backoff {
  const retryAfter = e instanceof CalDavError ? e.retryAfterMs : undefined;
  const ms =
    retryAfter === undefined
      ? Math.min(MINUTE * 2 ** (failures - 1), MAX_BACKOFF)
      : // The upper limit also keeps it within what setTimeout can do.
        Math.min(Math.max(retryAfter, MINUTE), DAY);
  return { since, ms, failures };
}

export function createSync({
  client,
  cache,
  mode,
  now = Date.now,
  random = Math.random,
  log = () => {},
  onPass = () => {},
}: SyncOptions) {
  let home: string | undefined;
  let running: Promise<void> | undefined;
  let timer: NodeJS.Timeout | undefined;
  let started = false;
  let stopped = false;
  let lastStart: number | undefined;
  /** Set by a failure that ended a pass. */
  let backoff: Backoff | undefined;
  /** By calendar id: those whose last sync failed on its own. */
  const failing = new Map<string, Backoff>();
  let outcome: "starting" | "ok" | "error" = "starting";
  let failureUnrecorded = false;
  let authFailed = false;
  let lastSuccessfulSyncAt: number | undefined;
  /** By calendar id. Kept in memory, so every start reconciles. */
  const reconciled = new Map<string, { at: number; differences: number }>();

  /** False also when the clock was set back, so that can't stall the sync. */
  const within = (since: number, ms: number) => {
    const passed = now() - since;
    return passed >= 0 && passed < ms;
  };

  /** A request's answer, unless stop() was called while it was pending. */
  async function live<T>(request: Promise<T>): Promise<T> {
    const answer = await request;
    if (stopped) throw new Error("sync stopped");
    return answer;
  }

  /** The stored hrefs of a calendar that `present` doesn't hold. */
  const absent = (id: string, present: Set<string>) =>
    cache
      .etags(id)
      .map((r) => r.href)
      .filter((href) => !present.has(href));

  /**
   * Fetches what differs from the cache and stores it together with `covers`.
   * Returns the number of resources fetched or deleted.
   */
  async function apply(
    { id, url }: CalendarInfo,
    listed: ResourceRef[],
    gone: string[],
    covers: Covers,
  ): Promise<number> {
    const have = new Map(cache.etags(id).map((r) => [r.href, r.etag]));
    const wanted = listed
      .filter((r) => have.get(r.href) !== r.etag)
      .map((r) => r.href);
    const { resources, missing } = await live(
      client.fetchResources(url, wanted),
    );
    cache.applySync(id, {
      upserts: resources.map((r) => ({ ...r, uid: eventUid(r.ics) })),
      // Missing: deleted between the listing and the multiget.
      deletes: [...gone, ...missing],
      full: false,
      ...covers,
    });
    return wanted.length + gone.length;
  }

  /** Compares a listing of every etag with the cache. */
  async function etagDiff(cal: CalendarInfo, covers: Covers): Promise<number> {
    const listed = await live(client.listEtags(cal.url));
    const gone = absent(cal.id, new Set(listed.map((r) => r.href)));
    return apply(cal, listed, gone, covers);
  }

  /** sync-collection from the stored token; without one, a full list. */
  async function incremental(cal: CalendarInfo, stored: string | undefined) {
    const full = stored === undefined;
    const listed = new Set<string>();
    const tokens = new Set([stored]);
    let token = stored;
    for (;;) {
      // The answer can be no newer than the moment it was asked for.
      const asked = now();
      const result = await live(client.syncChanges(cal.url, token));
      if (result.tokenRejected) {
        const { syncToken, ctag } = cal;
        await etagDiff(cal, { syncToken, ctag, syncedAt: now() });
        return;
      }
      const done = !result.truncated;
      let gone = result.deleted;
      if (full) {
        for (const r of result.changed) listed.add(r.href);
        // What a full list doesn't name is gone, once the list is complete.
        if (done) gone = [...gone, ...absent(cal.id, listed)];
      }
      await apply(cal, result.changed, gone, {
        // An unfinished full list starts over, or its deletions would be lost.
        syncToken: full && !done ? undefined : result.token,
        ctag: done ? cal.ctag : undefined,
        syncedAt: done ? asked : undefined,
      });
      if (done) return;
      if (tokens.has(result.token)) {
        throw new CalDavError("CalDAV sync token did not advance", 207);
      }
      tokens.add(result.token);
      token = result.token;
    }
  }

  const stored = (id: string) =>
    cache.calendars().find((c) => c.id === id) as CachedCalendar;

  async function syncCalendar(cal: CalendarInfo, passStart: number) {
    const before = stored(cal.id);
    const changed = cal.ctag === undefined || cal.ctag !== before.ctag;
    if (changed) await incremental(cal, before.syncToken);
    const last = reconciled.get(cal.id);
    if (!last || !within(last.at, DAY)) {
      // Read again: the sync above may have moved the token and ctag.
      const { syncToken, ctag } = stored(cal.id);
      const differences = await etagDiff(cal, {
        syncToken,
        ctag,
        syncedAt: now(),
      });
      reconciled.set(cal.id, { at: passStart, differences });
      if (differences > 0) {
        log({ level: "warn", msg: "reconcile found differences", differences });
      }
    } else if (!changed) {
      // The unchanged ctag is from the listing, made after the pass started.
      cache.markSynced(cal.id, passStart);
    }
  }

  /** Returns how many calendars are failing; throws what ends the pass. */
  async function syncAll(
    passStart: number,
    result: PassResult,
  ): Promise<number> {
    let calendars: CalendarInfo[];
    try {
      home ??= await live(client.discover());
      calendars = await live(client.listCalendars(home));
      authFailed = false; // the login worked
      result.loggedIn = true;
      // It would empty the cache, and count as success with nothing to serve.
      if (!calendars.some((c) => c.kind === "calendar")) {
        throw new CalDavError("CalDAV listing holds no calendar", 207);
      }
    } catch (e) {
      home = undefined;
      throw e;
    }
    cache.syncCalendars(calendars);
    const present = new Set(calendars.map((c) => c.id));
    for (const kept of [reconciled, failing]) {
      for (const id of kept.keys()) if (!present.has(id)) kept.delete(id);
    }

    for (const cal of calendars) {
      // stop() can come between two calendars that need no request.
      if (stopped) break;
      if (cal.kind === "subscription") continue;
      const before = failing.get(cal.id);
      if (before && within(before.since, before.ms)) continue;
      try {
        await syncCalendar(cal, passStart);
        failing.delete(cal.id);
      } catch (e) {
        if (stopped || endsPass(e)) throw e;
        const failures = (before?.failures ?? 0) + 1;
        failing.set(cal.id, backoffAfter(e, failures, now()));
        const error = describe(e);
        cache.recordError(cal.id, error);
        log({ level: "error", msg: "calendar sync failed", error });
      }
    }
    return failing.size;
  }

  /** Backs off, and marks every calendar so that queries show it as stale. */
  function endPass(e: unknown): void {
    const known = e instanceof CalDavError ? e : undefined;
    if (known?.fromHttp && known.status === 401) authFailed = true;
    outcome = "error";
    failureUnrecorded = true; // until every calendar below shows it
    backoff = backoffAfter(e, (backoff?.failures ?? 0) + 1, now());
    if (authFailed) backoff.ms = HOUR;

    const error = describe(e);
    log({
      level: "error",
      msg: "sync pass failed",
      error,
      retryInMs: backoff.ms,
    });
    for (const c of cache.calendars()) {
      if (c.kind === "calendar") cache.recordError(c.id, error);
    }
    failureUnrecorded = false;
  }

  async function pass(passStart: number, result: PassResult): Promise<void> {
    try {
      const failed = await syncAll(passStart, result);
      if (stopped) return;
      backoff = undefined;
      outcome = failed ? "error" : "ok";
      if (!failed) {
        failureUnrecorded = false;
        lastSuccessfulSyncAt = now();
        result.succeeded = true;
      }
    } catch (e) {
      if (!stopped) endPass(e);
    }
  }

  function report(result: PassResult): void {
    if (stopped) return;
    try {
      onPass({ ...result, authFailed });
    } catch {
      // The listener's trouble is not the sync's.
    }
  }

  function run(): Promise<void> {
    clearTimeout(timer);
    lastStart = now();
    const result = { succeeded: false, loggedIn: false, authFailed: false };
    running = pass(lastStart, result)
      // Only a broken cache or logger gets here; status() already says error.
      .catch(() => {})
      .finally(() => {
        running = undefined;
        schedule();
        report(result);
      });
    return running;
  }

  function schedule(
    delay = backoff?.ms ?? INTERVAL + (random() - 0.5) * JITTER,
  ): void {
    if (!started || stopped || mode !== "auto") return;
    // run(), not check(): a timer that fires a moment early must not be refused.
    timer = setTimeout(run, delay);
  }

  /** How long the floor and any backoff still forbid a check. */
  function holdOff(): number {
    const left = (since: number, ms: number) =>
      within(since, ms) ? since + ms - now() : 0;
    return Math.max(
      lastStart === undefined ? 0 : left(lastStart, FLOOR),
      backoff === undefined ? 0 : left(backoff.since, backoff.ms),
    );
  }

  return {
    /**
     * Runs the first check now; in auto mode, keeps checking. If a check is too
     * soon, it only schedules one (auto) or does nothing (manual).
     */
    start(): void {
      if (started || stopped) return;
      started = true;
      // A check already running schedules the next one when it ends.
      if (running) return;
      const wait = holdOff();
      if (wait > 0) schedule(wait);
      else void run();
    },

    /**
     * Stops the schedule. A running check writes nothing more; the promise
     * resolves once its pending request has been answered.
     */
    stop(): Promise<void> {
      stopped = true;
      clearTimeout(timer);
      return running ?? Promise.resolve();
    },

    /**
     * What a query in manual mode awaits before it reads the cache. Joins a
     * running check; does nothing within a minute of the last one or during a
     * backoff. Never rejects.
     */
    check(): Promise<void> {
      if (running) return running;
      return stopped || holdOff() > 0 ? Promise.resolve() : run();
    },

    /**
     * True if a failure could not be written to the cache, as on a full disk:
     * the calendars' lastError then doesn't show it.
     */
    failureUnrecorded: () => failureUnrecorded,

    status(): SyncStatus {
      const latest = [...reconciled.values()];
      return {
        state: authFailed ? "auth_failed" : outcome,
        lastSuccessfulSyncAt,
        lastReconcile: latest.length
          ? {
              at: Math.max(...latest.map((r) => r.at)),
              differences: latest.reduce((n, r) => n + r.differences, 0),
            }
          : undefined,
      };
    },
  };
}
