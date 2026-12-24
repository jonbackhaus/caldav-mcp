import { describe, expect, it } from "vitest";
import type { SyncStatus } from "../sync/sync.js";
import { health } from "./health.js";

const NOW = Date.parse("2026-12-24T12:00:00Z");
const MINUTE = 60_000;
const LIMIT = 30 * MINUTE;

const status = (state: SyncStatus["state"], age?: number): SyncStatus => ({
  state,
  lastSuccessfulSyncAt: age === undefined ? undefined : NOW - age,
  lastReconcile: undefined,
});

describe("health", () => {
  type Row = [SyncStatus["state"], number | undefined, string, string];
  // state, age of the last success, what auto says, what manual says
  it.each<Row>([
    ["starting", undefined, "starting", "starting"],
    ["ok", undefined, "stale", "stale"],
    ["error", undefined, "stale", "stale"],
    ["auth_failed", undefined, "auth_failed", "auth_failed"],
    ["auth_failed", 0, "auth_failed", "auth_failed"],
    ["auth_failed", 2 * LIMIT, "auth_failed", "auth_failed"],
    ["ok", 0, "ok", "ok"],
    ["ok", LIMIT, "ok", "ok"],
    ["ok", LIMIT + 1, "stale", "ok"],
    ["ok", 48 * 60 * MINUTE, "stale", "ok"],
    ["error", 0, "ok", "stale"],
    ["error", LIMIT, "ok", "stale"],
    ["error", LIMIT + 1, "stale", "stale"],
    // Only before the first pass, which cannot have a success behind it.
    ["starting", 0, "ok", "ok"],
  ])("%s, age %s: auto %s, manual %s", (state, age, auto, manual) => {
    for (const [mode, want] of [
      ["auto", auto],
      ["manual", manual],
    ] as const) {
      const found = health(status(state, age), mode, NOW);
      expect(found.body.status).toBe(want);
      expect(found.code).toBe(want === "ok" ? 200 : 503);
    }
  });

  it("gives the time and whole seconds of the last success", () => {
    expect(health(status("ok", 61_999), "auto", NOW).body).toEqual({
      status: "ok",
      lastSuccessfulSyncAt: "2026-12-24T11:58:58.001Z",
      ageSeconds: 61,
    });
  });

  it("gives nulls before the first success", () => {
    expect(health(status("starting"), "auto", NOW).body).toEqual({
      status: "starting",
      lastSuccessfulSyncAt: null,
      ageSeconds: null,
    });
  });

  it.each([
    [MINUTE, "ok", "ok"],
    [MINUTE + 1, "stale", "ok"],
    [24 * 60 * MINUTE, "stale", "ok"],
  ])(
    "with a success %s ms ahead: auto %s, manual %s",
    (ahead, auto, manual) => {
      for (const [mode, want] of [
        ["auto", auto],
        ["manual", manual],
      ] as const) {
        const found = health(status("ok", -ahead), mode, NOW);
        expect(found.body).toMatchObject({ status: want, ageSeconds: 0 });
        expect(found.code).toBe(want === "ok" ? 200 : 503);
      }
    },
  );
});
