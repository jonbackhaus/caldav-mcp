import { describe, expect, it, vi } from "vitest";
import { createGuardedFetch, type Exchange } from "./guarded-fetch.ts";

const URL_OK = "https://caldav.icloud.com/";

function setup(...responses: Response[]) {
  const send = vi.fn<typeof fetch>(
    async () => responses.shift() ?? new Response("ok"),
  );
  const exchanges: Exchange[] = [];
  const guarded = createGuardedFetch({
    fetch: send,
    minIntervalMs: 0,
    onExchange: (e) => exchanges.push(e),
  });
  return { send, exchanges, guarded };
}

const redirectTo = (location: string, status = 301) =>
  new Response(null, { status, headers: { location } });

describe("createGuardedFetch", () => {
  it.each(["PROPFIND", "REPORT", "GET", "OPTIONS", "propfind"])(
    "allows %s",
    async (method) => {
      const { guarded, send } = setup();
      await guarded(URL_OK, { method });
      expect(send).toHaveBeenCalledOnce();
    },
  );

  it.each([
    "PUT",
    "DELETE",
    "PROPPATCH",
    "MKCALENDAR",
    "MKCOL",
    "POST",
    "PATCH",
    "MOVE",
    "COPY",
    "put",
  ])("rejects %s before anything is sent", async (method) => {
    const { guarded, send } = setup();
    await expect(guarded(URL_OK, { method })).rejects.toThrow(/not read-only/);
    expect(send).not.toHaveBeenCalled();
  });

  it("checks the method of a Request object", async () => {
    const { guarded, send } = setup();
    await expect(
      guarded(new Request(URL_OK, { method: "DELETE" })),
    ).rejects.toThrow();
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    "http://caldav.icloud.com/",
    "https://example.com/",
    "https://icloud.com.example.com/",
    "https://noticloud.com/",
    "https://caldav.icloud.com:8443/",
  ])("rejects %s before anything is sent", async (url) => {
    const { guarded, send } = setup();
    await expect(guarded(url)).rejects.toThrow(/not an iCloud HTTPS/);
    expect(send).not.toHaveBeenCalled();
  });

  it("follows iCloud redirects, keeping method and auth", async () => {
    const { guarded, send, exchanges } = setup(
      redirectTo("https://p42-caldav.icloud.com/x/"),
    );
    const res = await guarded(URL_OK, {
      method: "PROPFIND",
      headers: { authorization: "Basic abc" },
      body: "<x/>",
    });
    expect(res.status).toBe(200);
    expect(String(send.mock.calls[1]?.[0])).toBe(
      "https://p42-caldav.icloud.com/x/",
    );
    const init = send.mock.calls[1]?.[1];
    expect(init?.method).toBe("PROPFIND");
    expect(new Headers(init?.headers).get("authorization")).toBe("Basic abc");
    expect(init?.redirect).toBe("manual");
    expect(exchanges.map((e) => e.status)).toEqual([301, 200]);
  });

  it("refuses a redirect that leaves iCloud", async () => {
    const { guarded, send } = setup(redirectTo("https://evil.example/"));
    await expect(guarded(URL_OK)).rejects.toThrow(/not an iCloud HTTPS/);
    expect(send).toHaveBeenCalledOnce();
  });

  it("returns the redirect itself when the caller asks for manual", async () => {
    const { guarded, send } = setup(redirectTo("https://evil.example/"));
    const res = await guarded(URL_OK, { redirect: "manual" });
    expect(res.status).toBe(301);
    expect(send).toHaveBeenCalledOnce();
  });

  it("gives up on a redirect loop", async () => {
    const send = vi.fn<typeof fetch>(async () => redirectTo(URL_OK));
    const guarded = createGuardedFetch({ fetch: send, minIntervalMs: 0 });
    await expect(guarded(URL_OK)).rejects.toThrow(/redirects/);
    expect(send.mock.calls.length).toBeLessThan(10);
  });

  it("stops for good on the first 429", async () => {
    const { guarded, send, exchanges } = setup(
      new Response("slow down", {
        status: 429,
        headers: { "retry-after": "60" },
      }),
    );
    await expect(guarded(URL_OK)).rejects.toThrow(/429/);
    await expect(guarded(URL_OK)).rejects.toThrow(/429/);
    expect(send).toHaveBeenCalledOnce();
    expect(exchanges[0]?.headers["retry-after"]).toBe("60");
  });

  it("records exchanges without credentials or cookies", async () => {
    const { guarded, exchanges } = setup(
      new Response("body", {
        headers: { "set-cookie": "session=s3cret", "x-thing": "1" },
      }),
    );
    const res = await guarded(URL_OK, {
      headers: { authorization: "Basic s3cret" },
    });
    expect(await res.text()).toBe("body");
    expect(exchanges[0]).toMatchObject({
      method: "GET",
      url: URL_OK,
      status: 200,
      body: "body",
    });
    expect(exchanges[0]?.headers["x-thing"]).toBe("1");
    expect(JSON.stringify(exchanges)).not.toContain("s3cret");
  });

  it("sends one request at a time, spaced by the minimum interval", async () => {
    vi.useFakeTimers();
    try {
      const starts: number[] = [];
      let active = 0;
      let maxActive = 0;
      const guarded = createGuardedFetch({
        minIntervalMs: 1000,
        fetch: async () => {
          starts.push(Date.now());
          maxActive = Math.max(maxActive, ++active);
          await new Promise((r) => setTimeout(r, 300));
          active--;
          return new Response("ok");
        },
      });
      const all = Promise.all([1, 2, 3].map(() => guarded(URL_OK)));
      await vi.runAllTimersAsync();
      await all;
      expect(maxActive).toBe(1);
      for (const i of [1, 2]) {
        expect((starts[i] ?? 0) - (starts[i - 1] ?? 0)).toBeGreaterThanOrEqual(
          1000,
        );
      }
    } finally {
      vi.useRealTimers();
    }
  });
});
