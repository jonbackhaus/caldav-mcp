import { describe, expect, it, vi } from "vitest";
import { listCollections } from "./s1-collections.ts";

const HOME = "https://p42-caldav.icloud.com/1234567890/calendars/";
const creds = { username: "someone@example.com", password: "abcd-efgh-ijkl" };

const response = (href: string, prop: string, missing = "") =>
  `<response><href>${href}</href>
    <propstat><prop>${prop}</prop><status>HTTP/1.1 200 OK</status></propstat>
    ${missing && `<propstat><prop>${missing}</prop><status>HTTP/1.1 404 Not Found</status></propstat>`}
  </response>`;

const body = `<?xml version="1.0"?>
<multistatus xmlns="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:cs="http://calendarserver.org/ns/">
${response("/1234567890/calendars/", "<resourcetype><collection/></resourcetype>")}
${response(
  "/1234567890/calendars/own/",
  `<displayname>Own</displayname>
   <resourcetype><collection/><c:calendar/></resourcetype>
   <c:supported-calendar-component-set><c:comp name="VEVENT"/></c:supported-calendar-component-set>
   <cs:getctag>ctag-1</cs:getctag><sync-token>token-1</sync-token>
   <owner><href>/1234567890/principal/</href></owner>
   <current-user-privilege-set><privilege><read/></privilege><privilege><write/></privilege></current-user-privilege-set>`,
)}
${response(
  "/1234567890/calendars/shared/",
  `<displayname>Shared</displayname>
   <resourcetype><collection/><c:calendar/><cs:shared/></resourcetype>
   <c:supported-calendar-component-set><c:comp name="VEVENT"/><c:comp name="VTODO"/></c:supported-calendar-component-set>
   <owner><href>/9876543210/principal/</href></owner>
   <current-user-privilege-set><privilege><read/></privilege></current-user-privilege-set>`,
  "<cs:getctag/><sync-token/>",
)}
${response(
  "/1234567890/calendars/sub/",
  `<displayname>Sub</displayname>
   <resourcetype><collection/><cs:subscribed/></resourcetype>
   <cs:source><href>https://feed.example/private-token.ics</href></cs:source>`,
)}
</multistatus>`;

const send = vi.fn<typeof fetch>(
  async () =>
    new Response(body, {
      status: 207,
      headers: { "content-type": "application/xml" },
    }),
);

describe("listCollections", () => {
  it("makes one depth-1 PROPFIND and leaves out the home itself", async () => {
    const list = await listCollections(HOME, creds, send);
    expect(send).toHaveBeenCalledOnce();
    const init = send.mock.calls[0]?.[1];
    expect(init?.method).toBe("PROPFIND");
    expect(new Headers(init?.headers).get("depth")).toBe("1");
    expect(list.map((c) => c.name)).toEqual(["Own", "Shared", "Sub"]);
  });

  it("describes an owned calendar", async () => {
    const [own] = await listCollections(HOME, creds, send);
    expect(own).toEqual({
      url: `${HOME}own/`,
      name: "Own",
      types: ["collection", "calendar"],
      components: ["VEVENT"],
      privileges: ["read", "write"],
      ownedByMe: true,
      hasCtag: true,
      hasSyncToken: true,
      hasSource: false,
    });
  });

  it("detects someone else's calendar and missing sync properties", async () => {
    const [, shared] = await listCollections(HOME, creds, send);
    expect(shared).toMatchObject({
      types: ["collection", "calendar", "shared"],
      components: ["VEVENT", "VTODO"],
      privileges: ["read"],
      ownedByMe: false,
      hasCtag: false,
      hasSyncToken: false,
    });
  });

  it("keeps non-calendar subscriptions but never returns the feed URL", async () => {
    const list = await listCollections(HOME, creds, send);
    expect(list[2]).toMatchObject({
      types: ["collection", "subscribed"],
      hasSource: true,
      ownedByMe: undefined,
    });
    expect(JSON.stringify(list)).not.toContain("private-token");
  });

  it("fails when the listing is refused", async () => {
    await expect(
      listCollections(
        HOME,
        creds,
        async () => new Response("", { status: 403 }),
      ),
    ).rejects.toThrow(/403/);
  });
});
