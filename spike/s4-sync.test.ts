import { describe, expect, it, vi } from "vitest";
import { diffEtags, listEtags, readState, syncReport } from "./s4-sync.ts";

const CAL = "https://p42-caldav.icloud.com/1234567890/calendars/own/";
const SELF = new URL(CAL).pathname;
const creds = { username: "someone@example.com", password: "abcd-efgh-ijkl" };

const xml = (inner: string, status = 207) =>
  new Response(
    `<?xml version="1.0"?><multistatus xmlns="DAV:" xmlns:cs="http://calendarserver.org/ns/">${inner}</multistatus>`,
    { status, headers: { "content-type": "application/xml" } },
  );
const item = (href: string, prop: string) =>
  `<response><href>${href}</href><propstat><prop>${prop}</prop><status>HTTP/1.1 200 OK</status></propstat></response>`;
const gone = (href: string) =>
  `<response><href>${href}</href><status>HTTP/1.1 404 Not Found</status></response>`;

describe("readState", () => {
  it("reads the ctag and sync-token with a depth-0 PROPFIND", async () => {
    const send = vi.fn<typeof fetch>(async () =>
      xml(item(SELF, "<cs:getctag>c1</cs:getctag><sync-token>t1</sync-token>")),
    );
    expect(await readState(CAL, creds, send)).toEqual({
      ctag: "c1",
      token: "t1",
    });
    const headers = new Headers(send.mock.calls[0]?.[1]?.headers);
    expect(headers.get("depth")).toBe("0");
  });
});

describe("listEtags", () => {
  it("maps members to etags without the collection itself", async () => {
    const send = async () =>
      xml(
        item(SELF, "<getetag>self</getetag>") +
          item(`${SELF}a.ics`, "<getetag>1</getetag>"),
      );
    expect(await listEtags(CAL, creds, send)).toEqual({
      [`${SELF}a.ics`]: "1",
    });
  });
});

describe("syncReport", () => {
  it("separates changed from deleted and returns the new token", async () => {
    const send = vi.fn<typeof fetch>(async () =>
      xml(
        `${item(`${SELF}a.ics`, "<getetag>2</getetag>")}${gone(`${SELF}b.ics`)}<sync-token>t2</sync-token>`,
      ),
    );
    expect(await syncReport(CAL, "t1", creds, send)).toEqual({
      status: 207,
      token: "t2",
      changed: { [`${SELF}a.ics`]: "2" },
      deleted: [`${SELF}b.ics`],
      error: undefined,
    });
    const body = String(send.mock.calls[0]?.[1]?.body);
    expect(body).toMatch(/sync-token>t1</);
  });

  it("handles a report with no changes", async () => {
    const send = async () => xml("<sync-token>t1</sync-token>");
    expect(await syncReport(CAL, "t1", creds, send)).toEqual({
      status: 207,
      token: "t1",
      changed: {},
      deleted: [],
      error: undefined,
    });
  });

  it("reports a rejected token instead of throwing", async () => {
    const send = async () =>
      new Response('<error xmlns="DAV:"><valid-sync-token/></error>', {
        status: 403,
        headers: { "content-type": "application/xml" },
      });
    const res = await syncReport(CAL, "bad", creds, send);
    expect(res).toMatchObject({ status: 403, token: undefined, changed: {} });
    expect(res.error).toContain("valid-sync-token");
  });
});

describe("diffEtags", () => {
  it("finds added, changed and deleted resources", () => {
    expect(
      diffEtags({ a: "1", b: "1", c: "1" }, { a: "1", b: "2", d: "1" }),
    ).toEqual({ added: ["d"], changed: ["b"], deleted: ["c"] });
  });
});
