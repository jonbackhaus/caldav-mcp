import { describe, expect, it } from "vitest";
import { discover, probeWrongPassword } from "./s0-discovery.ts";

const creds = { username: "someone@example.com", password: "abcd-efgh-ijkl" };

const multistatus = (href: string, prop: string) =>
  new Response(
    `<?xml version="1.0"?><multistatus xmlns="DAV:"><response><href>${href}</href><propstat><prop>${prop}</prop><status>HTTP/1.1 200 OK</status></propstat></response></multistatus>`,
    { status: 207, headers: { "content-type": "text/xml" } },
  );

/** Synthetic iCloud: no well-known redirect, home set on a partition host. */
const fakeICloud: typeof fetch = async (input, init) => {
  const url = new URL(String(input));
  const auth = new Headers(init?.headers).get("authorization");
  if (auth !== `Basic ${btoa(`${creds.username}:${creds.password}`)}`) {
    return new Response("", {
      status: 401,
      headers: { "www-authenticate": 'Basic realm="iCloud"' },
    });
  }
  if (url.pathname === "/") {
    return multistatus(
      "/",
      "<current-user-principal><href>/1234567890/principal/</href></current-user-principal>",
    );
  }
  if (url.pathname === "/1234567890/principal/") {
    return multistatus(
      "/1234567890/principal/",
      '<calendar-home-set xmlns="urn:ietf:params:xml:ns:caldav"><href xmlns="DAV:">https://p42-caldav.icloud.com:443/1234567890/calendars/</href></calendar-home-set>',
    );
  }
  return new Response("", { status: 404 });
};

describe("discover", () => {
  it("resolves the principal, home set and partition host", async () => {
    const result = await discover(creds, fakeICloud);
    expect(result.principalUrl).toBe(
      "https://caldav.icloud.com/1234567890/principal/",
    );
    expect(result.homeUrl).toBe(
      "https://p42-caldav.icloud.com/1234567890/calendars/",
    );
    expect(result.partitionHost).toBe("p42-caldav.icloud.com");
  });

  it("fails on bad credentials", async () => {
    await expect(
      discover({ ...creds, password: "nope" }, fakeICloud),
    ).rejects.toThrow(/401/);
  });
});

describe("probeWrongPassword", () => {
  it("makes one request with a password that is not the real one", async () => {
    const seen: (string | null)[] = [];
    const res = await probeWrongPassword(creds, async (input, init) => {
      seen.push(new Headers(init?.headers).get("authorization"));
      return fakeICloud(input, init);
    });
    expect(res.status).toBe(401);
    expect(seen).toHaveLength(1);
    expect(atob(seen[0]?.replace("Basic ", "") ?? "")).not.toContain(
      creds.password,
    );
  });
});
