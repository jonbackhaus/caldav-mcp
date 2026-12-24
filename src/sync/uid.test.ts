import { describe, expect, it } from "vitest";
import { eventUid } from "./uid.js";

const ics = (...lines: string[]) =>
  ["BEGIN:VCALENDAR", ...lines, "END:VCALENDAR", ""].join("\r\n");
const event = (...lines: string[]) => ["BEGIN:VEVENT", ...lines, "END:VEVENT"];

describe("eventUid", () => {
  it("reads the UID of the VEVENT", () => {
    expect(eventUid(ics(...event("UID:abc@example.test")))).toBe(
      "abc@example.test",
    );
  });

  it("joins folded lines", () => {
    expect(eventUid(ics(...event("UID:abc", " def", "\tghi")))).toBe(
      "abcdefghi",
    );
  });

  it("skips parameters, also quoted ones with a colon", () => {
    expect(eventUid(ics(...event('uid;X-A="b:c";X-D=e:abc')))).toBe("abc");
  });

  it("ignores a UID in a VTIMEZONE or a VALARM", () => {
    expect(
      eventUid(
        ics(
          "BEGIN:VTIMEZONE",
          "UID:zone",
          "END:VTIMEZONE",
          ...event("BEGIN:VALARM", "UID:alarm", "END:VALARM", "UID:event"),
        ),
      ),
    ).toBe("event");
  });

  it("accepts bare newlines", () => {
    expect(eventUid("BEGIN:VEVENT\nUID:abc\nEND:VEVENT\n")).toBe("abc");
  });

  it.each([
    ["no UID", ics(...event("SUMMARY:x"))],
    ["an empty UID", ics(...event("UID:"))],
    ["only an alarm's UID", ics(...event("BEGIN:VALARM", "UID:a"))],
    ["a UID outside any VEVENT", ics("UID:a")],
    ["something that is not iCalendar", "<html>"],
    ["nothing", ""],
  ])("is undefined with %s", (_, text) => {
    expect(eventUid(text)).toBeUndefined();
  });
});
