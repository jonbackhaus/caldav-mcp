/**
 * The only way spike code may talk to iCloud. Enforces the ground rules in
 * docs/spike-0001-icloud-caldav.md before a request leaves the process:
 * read-only methods, iCloud HTTPS hosts, one request at a time and at most one
 * per second, and a hard stop on the first 429.
 */

const READ_ONLY_METHODS = new Set(["PROPFIND", "REPORT", "GET", "OPTIONS"]);
const MAX_REDIRECTS = 5;
const TIMEOUT_MS = 30_000;

/** One request/response pair. Request headers are left out: they hold the password. */
export interface Exchange {
  method: string;
  url: string;
  status: number;
  ms: number;
  headers: Record<string, string>;
  body: string;
}

export interface GuardedFetchOptions {
  fetch?: typeof fetch;
  minIntervalMs?: number;
  onExchange?: (exchange: Exchange) => void;
}

function assertICloud(url: URL): void {
  const { protocol, hostname, port } = url;
  if (
    protocol !== "https:" ||
    port !== "" ||
    !(hostname === "icloud.com" || hostname.endsWith(".icloud.com"))
  ) {
    throw new Error(`Refused: ${url.origin} is not an iCloud HTTPS host`);
  }
}

export function createGuardedFetch({
  fetch: send = fetch,
  minIntervalMs = 1000,
  onExchange,
}: GuardedFetchOptions = {}): typeof fetch {
  let queue: Promise<unknown> = Promise.resolve();
  let nextStart = 0;
  let rateLimited = false;

  const sendOne = async (url: URL, init: RequestInit): Promise<Response> => {
    // Latched, because tsdav swallows some errors and tries the next URL.
    if (rateLimited) throw new Error("Stopped: iCloud already returned 429");

    const wait = nextStart - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    const start = Date.now();
    nextStart = start + minIntervalMs;

    const res = await send(url.href, {
      ...init,
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.status === 429) rateLimited = true;

    const body = await res.clone().text();
    const headers = Object.fromEntries(res.headers);
    delete headers["set-cookie"];
    onExchange?.({
      method: init.method ?? "GET",
      url: url.href,
      status: res.status,
      ms: Date.now() - start,
      headers,
      body,
    });
    if (rateLimited) throw new Error("Stopped: iCloud returned 429");
    return res;
  };

  return async (input, init) => {
    const req = new Request(input, init);
    const method = req.method.toUpperCase();
    if (!READ_ONLY_METHODS.has(method)) {
      throw new Error(`Refused: ${method} is not read-only`);
    }
    let url = new URL(req.url);
    assertICloud(url);
    const body = await req.text();
    const outgoing: RequestInit = { method, headers: req.headers };
    if (body) outgoing.body = body;

    // Redirects are followed here, not by fetch, so every hop is checked and
    // the credentials reach the iCloud partition host but nowhere else.
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const target = url;
      const attempt = queue.then(() => sendOne(target, outgoing));
      queue = attempt.catch(() => {});
      const res = await attempt;

      const location = res.headers.get("location");
      const redirected = res.status >= 300 && res.status < 400 && location;
      if (!redirected || req.redirect === "manual") return res;
      url = new URL(location, url);
      assertICloud(url);
    }
    throw new Error(`Refused: more than ${MAX_REDIRECTS} redirects`);
  };
}
