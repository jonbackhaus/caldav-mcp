import { describe, expect, it } from "vitest";
import { readCredentials, redact } from "./run.ts";

const creds = { username: "someone@example.com", password: "abcd-efgh-ijkl" };

describe("readCredentials", () => {
  it("names every missing or blank variable and no values", () => {
    expect(() => readCredentials({})).toThrow(
      /ICLOUD_APPLE_ID.*ICLOUD_APP_PASSWORD/,
    );
    const env = { ICLOUD_APPLE_ID: creds.username, ICLOUD_APP_PASSWORD: " " };
    expect(() => readCredentials(env)).toThrow("ICLOUD_APP_PASSWORD");
    expect(() => readCredentials(env)).not.toThrow(creds.username);
  });
});

describe("redact", () => {
  it("hides account ids and credentials but keeps the partition host", () => {
    const out = redact(
      `https://p42-caldav.icloud.com/1234567890/x ${creds.username} ${creds.password}`,
      creds,
    );
    expect(out).toBe(
      "https://p42-caldav.icloud.com/<id>/x <redacted> <redacted>",
    );
  });
});
