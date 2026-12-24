/**
 * The only way the broker may talk to iCloud CalDAV. Enforced before a request
 * leaves the process: read-only methods, iCloud HTTPS hosts on every redirect
 * hop, one request at a time and by default at most one per second.
 */

const READ_ONLY_METHODS = new Set(["PROPFIND", "REPORT", "GET", "OPTIONS"]);
const MAX_REDIRECTS = 5;
const TIMEOUT_MS = 30_000;

/** A request the guard would not send. The message is safe to log. */
export class GuardError extends Error {
  override name = "GuardError";
}

export interface GuardedFetchOptions {
  fetch?: typeof fetch;
  minIntervalMs?: number;
}

function assertICloud(url: URL): void {
  const { protocol, hostname, port } = url;
  if (
    protocol !== "https:" ||
    port !== "" ||
    !(hostname === "icloud.com" || hostname.endsWith(".icloud.com"))
  ) {
    // The URL is left out: it may be a feed URL, which is a secret.
    throw new GuardError("Refused: not an iCloud HTTPS host");
  }
}

export function createGuardedFetch({
  fetch: send = fetch,
  minIntervalMs = 1000,
}: GuardedFetchOptions = {}): typeof fetch {
  let queue: Promise<unknown> = Promise.resolve();
  let nextStart = 0; // performance.now(): a clock change must not stall requests

  const sendOne = async (url: URL, init: RequestInit): Promise<Response> => {
    const wait = nextStart - performance.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    nextStart = performance.now() + minIntervalMs;

    const res = await send(url.href, {
      ...init,
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    // Read the body here, so the next request waits for the whole response.
    const body = await res.arrayBuffer();
    return new Response(body.byteLength ? body : null, res);
  };

  return async (input, init) => {
    const req = new Request(input, init);
    const method = req.method.toUpperCase();
    if (!READ_ONLY_METHODS.has(method)) {
      throw new GuardError(`Refused: ${method} is not read-only`);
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
    throw new GuardError(`Refused: more than ${MAX_REDIRECTS} redirects`);
  };
}
