import { describe, expect, it, vi } from "vitest";
import { createGuardedFetch } from "./guarded-fetch.js";

const URL_OK = "https://caldav.icloud.com/";

function setup(...responses: Response[]) {
  const send = vi.fn<typeof fetch>(
    async () => responses.shift() ?? new Response("ok"),
  );
  const guarded = createGuardedFetch({ fetch: send, minIntervalMs: 0 });
  return { send, guarded };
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

  it("follows iCloud redirects, keeping method, auth and body", async () => {
    const { guarded, send } = setup(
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
    expect(init?.body).toBe("<x/>");
    expect(new Headers(init?.headers).get("authorization")).toBe("Basic abc");
    expect(init?.redirect).toBe("manual");
  });

  it("refuses a redirect that leaves iCloud, without naming it", async () => {
    const { guarded, send } = setup(
      redirectTo("https://evil.example/token.ics"),
    );
    const error = await guarded(URL_OK).catch((e: unknown) => e);
    expect(String(error)).toMatch(/not an iCloud HTTPS/);
    expect(String(error)).not.toContain("evil");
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

  it("passes a 429 through and stays usable", async () => {
    const { guarded, send } = setup(
      new Response("slow down", {
        status: 429,
        headers: { "retry-after": "60" },
      }),
    );
    const limited = await guarded(URL_OK);
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("60");
    expect((await guarded(URL_OK)).status).toBe(200);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("carries on after a failed request", async () => {
    let calls = 0;
    const guarded = createGuardedFetch({
      minIntervalMs: 0,
      fetch: async () => {
        if (calls++ === 0) throw new TypeError("fetch failed");
        return new Response("ok");
      },
    });
    await expect(guarded(URL_OK)).rejects.toThrow("fetch failed");
    expect(await (await guarded(URL_OK)).text()).toBe("ok");
  });

  it("holds the next request until the body has arrived", async () => {
    let finish = () => {};
    let calls = 0;
    const guarded = createGuardedFetch({
      minIntervalMs: 0,
      fetch: async () => {
        if (calls++ > 0) return new Response("second");
        return new Response(
          new ReadableStream({
            start(controller) {
              finish = () => {
                controller.enqueue(new TextEncoder().encode("first"));
                controller.close();
              };
            },
          }),
        );
      },
    });
    const first = guarded(URL_OK);
    const second = guarded(URL_OK);
    await new Promise((r) => setTimeout(r, 20));
    expect(calls).toBe(1);
    finish();
    expect(await (await first).text()).toBe("first");
    expect(await (await second).text()).toBe("second");
  });

  it("spaces requests by one second unless told otherwise", async () => {
    vi.useFakeTimers();
    try {
      const starts: number[] = [];
      let active = 0;
      let maxActive = 0;
      const guarded = createGuardedFetch({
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
