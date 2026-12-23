import { describe, expect, it } from "vitest";
import type { Occurrence } from "./lib/expand.ts";
import { compare } from "./s5-recurrence.ts";

const occ = (start: string, status = "CONFIRMED"): Occurrence => ({
  start,
  end: start,
  allDay: false,
  recurrenceId: null,
  status,
  moved: false,
});

describe("compare", () => {
  it("counts matches, one-sided occurrences and status differences", () => {
    const ours = new Map([
      ["u1", [occ("a"), occ("b"), occ("c", "CANCELLED")]],
      ["u2", [occ("a")]],
    ]);
    const theirs = new Map([
      ["u1", [occ("a"), occ("c")]],
      ["u3", [occ("a")]],
    ]);
    const result = compare(ours, theirs);
    expect(result.matched).toBe(2);
    expect(result.onlyOurs.map((d) => `${d.uid} ${d.start}`)).toEqual([
      "u1 b",
      "u2 a",
    ]);
    expect(result.onlyTheirs.map((d) => `${d.uid} ${d.start}`)).toEqual([
      "u3 a",
    ]);
    expect(result.statusDiffers.map((d) => d.start)).toEqual(["c"]);
  });
});
