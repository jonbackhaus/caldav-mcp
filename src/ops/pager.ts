/**
 * The healthchecks.io dead-man's switch (ADR-0001 D9): it is told how each sync
 * pass ended, and pings accordingly. Pings carry nothing but the URL.
 *
 * The URL is a secret, and fetch's error messages can quote it: log an error's
 * name or an HTTP status only.
 */
import { errorName, type Log } from "../log.js";
import type { PassResult } from "../sync/sync.js";

const TIMEOUT_MS = 10_000;
const ATTEMPTS = 3;
const RETRY_MS = 5000;
/** Between rounds of attempts at a /fail, which no later pass may bring. */
const SLOW_RETRY_MS = 5 * 60_000;

type Signal = "success" | "fail";

export interface PagerOptions {
  /** Without one, nothing is ever sent. */
  url: string | undefined;
  mode: "auto" | "manual";
  log: Log;
  fetch?: typeof fetch;
}

export interface Pager {
  passed(result: PassResult): void;
  /** Drops what is pending; nothing is sent afterwards. */
  stop(): void;
}

function failUrl(url: string): string {
  const fail = new URL(url);
  fail.pathname = `${fail.pathname.replace(/\/$/, "")}/fail`;
  return fail.href;
}

/**
 * healthchecks.io answers 200 also to a ping it ignored, such as one for a check
 * that does not exist. Only these fixed words are logged, never the body.
 */
function refusal(status: number, body: string): string | undefined {
  if (status === 201 || (status === 200 && body.trim() === "OK")) return;
  if (status !== 200) return "unexpected status";
  if (body.includes("not found")) return "check not found";
  if (body.includes("rate limited")) return "rate limited";
  return "unexpected body";
}

export function createPager({
  url,
  mode,
  log,
  fetch: send = fetch,
}: PagerOptions): Pager {
  if (url === undefined) {
    log({
      level: "warn",
      msg: "HEALTHCHECK_PING_URL is not set: paging is off",
    });
    return { passed: () => {}, stop: () => {} };
  }

  const urls = { success: url, fail: failUrl(url) };
  const stopping = new AbortController();
  /** The latest thing to say that has not been delivered. */
  let owed: Signal | undefined;
  let delivering = false;
  let slowRetry: NodeJS.Timeout | undefined;
  /**
   * Manual mode: an alert may be open. True at every start, as a new password
   * needs a restart, which forgets that there was one.
   */
  let uncleared = true;

  async function ping(signal: Signal): Promise<boolean> {
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), TIMEOUT_MS).unref();
    try {
      const res = await send(urls[signal], {
        redirect: "manual",
        signal: AbortSignal.any([stopping.signal, timeout.signal]),
      });
      const reason = refusal(res.status, await res.text());
      if (reason === undefined) return true;
      log({
        level: "error",
        msg: "ping failed",
        signal,
        status: res.status,
        reason,
      });
    } catch (e) {
      if (!stopping.signal.aborted) {
        log({
          level: "error",
          msg: "ping failed",
          signal,
          error: errorName(e),
        });
      }
    } finally {
      clearTimeout(timer);
    }
    return false;
  }

  /** One request at a time, so that an old ping can't land after a newer one. */
  async function deliver(): Promise<void> {
    if (delivering) return;
    delivering = true;
    clearTimeout(slowRetry);
    let trying: Signal | undefined;
    let tries = 0;
    while (owed && !stopping.signal.aborted) {
      const signal: Signal = owed;
      if (signal !== trying) {
        trying = signal;
        tries = 0;
      }
      if (await ping(signal)) {
        if (owed === signal) owed = undefined;
      } else if (++tries >= ATTEMPTS && owed === signal) {
        break; // still owed
      } else {
        await new Promise((done) => setTimeout(done, RETRY_MS).unref());
      }
    }
    delivering = false;
    // In manual mode the next pass may be an hour away, or never come.
    if (owed === "fail" && !stopping.signal.aborted) {
      slowRetry = setTimeout(() => void deliver(), SLOW_RETRY_MS).unref();
    }
  }

  return {
    passed({ succeeded, loggedIn, authFailed }) {
      if (authFailed) {
        owed = "fail";
        uncleared = true;
      } else if (mode === "auto") {
        if (succeeded) owed = "success";
        // A success not yet delivered is no longer true.
        else if (owed === "success") owed = undefined;
      } else if (loggedIn && uncleared) {
        owed = "success";
        uncleared = false;
      }
      void deliver();
    },

    stop() {
      owed = undefined;
      clearTimeout(slowRetry);
      stopping.abort();
    },
  };
}
