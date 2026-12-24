import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "./config.js";

const valid = {
  ICLOUD_APPLE_ID: "someone@example.com",
  ICLOUD_APP_PASSWORD: "abcd-efgh-ijkl-mnop",
  CLIENT_REGISTRY_PATH: "/etc/caldav-mcp/clients.json",
};

describe("loadConfig", () => {
  it("returns config with defaults for optional vars", () => {
    const c = loadConfig(valid);
    expect(c.appleId).toBe("someone@example.com");
    expect(c.appPassword).toBe("abcd-efgh-ijkl-mnop");
    expect(c.clientRegistryPath).toBe("/etc/caldav-mcp/clients.json");
    expect(c.port).toBe(8080);
    expect(c.dataDir).toBe("/data");
    expect(c.healthPingUrl).toBeUndefined();
  });

  it("honours optional overrides", () => {
    const c = loadConfig({
      ...valid,
      PORT: "9000",
      DATA_DIR: "/var/lib/x",
      HEALTHCHECK_PING_URL: "https://hc-ping.com/abc",
    });
    expect(c.port).toBe(9000);
    expect(c.dataDir).toBe("/var/lib/x");
    expect(c.healthPingUrl).toBe("https://hc-ping.com/abc");
  });

  for (const name of Object.keys(valid)) {
    it(`names ${name} when missing`, () => {
      const env: Record<string, string> = { ...valid };
      delete env[name];
      expect(() => loadConfig(env)).toThrow(name);
    });

    it(`treats blank ${name} as missing`, () => {
      expect(() => loadConfig({ ...valid, [name]: "   " })).toThrow(name);
    });
  }

  it("reports all missing variables at once", () => {
    try {
      loadConfig({});
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ConfigError);
      for (const name of Object.keys(valid)) {
        expect((e as Error).message).toContain(name);
      }
    }
  });

  it.each([
    "http://hc-ping.com/Synthetic-secret",
    "hc-ping.com/Synthetic-secret",
    "https://user:Synthetic-secret@hc-ping.com/x",
    "https://",
  ])("rejects HEALTHCHECK_PING_URL %s, quoting none of it", (url) => {
    const load = () => loadConfig({ ...valid, HEALTHCHECK_PING_URL: url });
    expect(load).toThrow(ConfigError);
    expect(load).toThrow("HEALTHCHECK_PING_URL");
    expect(load).not.toThrow("Synthetic-secret");
  });

  it.each(["", "   "])(
    "rejects HEALTHCHECK_PING_URL set to '%s', which is not the same as unset",
    (url) => {
      const load = () => loadConfig({ ...valid, HEALTHCHECK_PING_URL: url });
      expect(load).toThrow(ConfigError);
      expect(load).toThrow("HEALTHCHECK_PING_URL is set but empty");
    },
  );

  it.each(["0x23E7", "9.191e3", "+9191", "9191.0", "0b11", "0", "65536"])(
    "rejects PORT %s",
    (port) => {
      expect(() => loadConfig({ ...valid, PORT: port })).toThrow("PORT");
    },
  );

  it("trims the blanks around PORT", () => {
    expect(loadConfig({ ...valid, PORT: " 9191 " }).port).toBe(9191);
  });

  it("rejects an invalid PORT", () => {
    expect(() => loadConfig({ ...valid, PORT: "nope" })).toThrow("PORT");
    expect(() => loadConfig({ ...valid, PORT: "99999" })).toThrow("PORT");
  });

  it("defaults the query and sync settings", () => {
    expect(loadConfig(valid)).toMatchObject({
      syncMode: "auto",
      referenceZone: "America/New_York",
      maxWindowDays: 366,
    });
  });

  it("honours the query and sync settings", () => {
    const c = loadConfig({
      ...valid,
      SYNC_MODE: "manual",
      REFERENCE_TIME_ZONE: "Europe/Paris",
      MAX_WINDOW_DAYS: "31",
    });
    expect(c).toMatchObject({
      syncMode: "manual",
      referenceZone: "Europe/Paris",
      maxWindowDays: 31,
    });
  });

  it.each([
    ["SYNC_MODE", "sometimes-secret"],
    ["REFERENCE_TIME_ZONE", "Mars/Secret"],
    ["REFERENCE_TIME_ZONE", "+05:00"],
    ["MAX_WINDOW_DAYS", "0"],
    ["MAX_WINDOW_DAYS", "-1"],
    ["MAX_WINDOW_DAYS", "1.5"],
    ["MAX_WINDOW_DAYS", "many"],
  ])("rejects %s=%s by name only", (name, value) => {
    expect(() => loadConfig({ ...valid, [name]: value })).toThrow(ConfigError);
    try {
      loadConfig({ ...valid, [name]: value });
    } catch (e) {
      expect((e as Error).message).toContain(name);
      if (value.length > 3) expect((e as Error).message).not.toContain(value);
    }
  });

  it("never includes secret values in errors", () => {
    try {
      loadConfig({ ...valid, CLIENT_REGISTRY_PATH: "", PORT: "x" });
      expect.unreachable();
    } catch (e) {
      const msg = (e as Error).message;
      expect(msg).not.toContain(valid.ICLOUD_APP_PASSWORD);
      expect(msg).not.toContain(valid.ICLOUD_APPLE_ID);
    }
  });
});
