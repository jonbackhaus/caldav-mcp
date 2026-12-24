import { describe, expect, it } from "vitest";
import {
  authenticate,
  type Client,
  type ClientRegistry,
  filterCalendars,
  hashToken,
  hasScope,
  isCalendarAllowed,
  parseClientRegistry,
} from "./auth.js";

const READER = "reader-token-synthetic-0001";
const WRITER = "writer-token-synthetic-0002";

const registryJson = [
  {
    id: "meal-planner",
    tokenHash: hashToken(READER),
    scopes: ["calendar:read"],
    calendars: ["https://cal.example/a/", "https://cal.example/b/"],
  },
  { id: "admin", tokenHash: hashToken(WRITER), scopes: ["calendar:write"] },
];

function registry(): ClientRegistry {
  return parseClientRegistry(registryJson);
}

const client = (i: number) => registry().clients[i] as Client;

describe("parseClientRegistry", () => {
  it("parses valid clients", () => {
    expect(registry().clients).toHaveLength(2);
  });

  it.each([
    ["non-array", {}],
    ["missing id", [{ tokenHash: hashToken("x"), scopes: [] }]],
    ["bad hash", [{ id: "a", tokenHash: "plaintext-token", scopes: [] }]],
    [
      "unknown scope",
      [{ id: "a", tokenHash: hashToken("x"), scopes: ["root"] }],
    ],
    [
      "bad calendars",
      [{ id: "a", tokenHash: hashToken("x"), scopes: [], calendars: [1] }],
    ],
    [
      "duplicate id",
      [
        { id: "a", tokenHash: hashToken("x"), scopes: [] },
        { id: "a", tokenHash: hashToken("y"), scopes: [] },
      ],
    ],
  ])("rejects %s", (_n, input) => {
    expect(() => parseClientRegistry(input)).toThrow();
  });

  it("never echoes a plaintext token placed in tokenHash", () => {
    const secret = "super-secret-plaintext-token";
    try {
      parseClientRegistry([{ id: "a", tokenHash: secret, scopes: [] }]);
      expect.unreachable();
    } catch (e) {
      expect(String(e)).not.toContain(secret);
    }
  });
});

describe("authenticate", () => {
  it("accepts a valid bearer token", () => {
    const r = authenticate(registry(), `Bearer ${READER}`);
    expect(r.ok && r.client.id).toBe("meal-planner");
  });

  it("is case-insensitive on the scheme", () => {
    expect(authenticate(registry(), `bearer ${WRITER}`).ok).toBe(true);
  });

  it.each([
    ["missing", undefined],
    ["empty", ""],
    ["wrong scheme", `Basic ${READER}`],
    ["no token", "Bearer "],
    ["unknown token", "Bearer nope"],
  ])("rejects %s", (_n, header) => {
    const r = authenticate(registry(), header);
    expect(r.ok).toBe(false);
  });

  it("never echoes the presented token in the failure", () => {
    const r = authenticate(registry(), "Bearer leaky-presented-token");
    expect(JSON.stringify(r)).not.toContain("leaky-presented-token");
  });
});

describe("hasScope", () => {
  it("read client has read only", () => {
    const c = client(0);
    expect(hasScope(c, "calendar:read")).toBe(true);
    expect(hasScope(c, "calendar:write")).toBe(false);
  });

  it("write implies read", () => {
    const c = client(1);
    expect(hasScope(c, "calendar:read")).toBe(true);
    expect(hasScope(c, "calendar:write")).toBe(true);
  });
});

describe("calendar allowlist", () => {
  it("restricts to listed IDs", () => {
    const c = client(0);
    expect(isCalendarAllowed(c, "https://cal.example/a/")).toBe(true);
    expect(isCalendarAllowed(c, "https://cal.example/z/")).toBe(false);
  });

  it("allows all when no allowlist is set", () => {
    expect(isCalendarAllowed(client(1), "anything")).toBe(true);
  });

  it("empty allowlist allows nothing", () => {
    const c = parseClientRegistry([
      {
        id: "a",
        tokenHash: hashToken("x"),
        scopes: ["calendar:read"],
        calendars: [],
      },
    ]).clients[0] as Client;
    expect(isCalendarAllowed(c, "x")).toBe(false);
  });

  it("filterCalendars hides disallowed calendars", () => {
    const c = client(0);
    const cals = [
      { id: "https://cal.example/a/" },
      { id: "https://cal.example/z/" },
    ];
    expect(filterCalendars(c, cals)).toEqual([
      { id: "https://cal.example/a/" },
    ]);
  });
});

describe("parseClientRegistry unknown keys", () => {
  const valid = {
    id: "bot",
    tokenHash: hashToken("synthetic-token"),
    scopes: ["calendar:read"],
  };

  it("rejects a misspelled key, quoting neither it nor its value", () => {
    const entry = { ...valid, calendar: ["Synthetic-secret"] };
    expect(() => parseClientRegistry([valid, entry])).toThrow(
      new Error("clients[1]: unknown key"),
    );
  });
});
