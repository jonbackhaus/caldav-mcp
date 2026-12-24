import { createHash, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";

export type Scope = "calendar:read" | "calendar:write";
const SCOPES: readonly string[] = ["calendar:read", "calendar:write"];
const KEYS: readonly string[] = ["id", "tokenHash", "scopes", "calendars"];

export interface Client {
  readonly id: string;
  /** Hex SHA-256 of the bearer token. Plaintext is never stored. */
  readonly tokenHash: string;
  readonly scopes: readonly Scope[];
  /** Calendar IDs this client may see. Undefined = unrestricted; [] = none. */
  readonly calendars?: readonly string[];
}

export interface ClientRegistry {
  readonly clients: readonly Client[];
}

export type AuthResult =
  | { readonly ok: true; readonly client: Client }
  | {
      readonly ok: false;
      readonly reason: "missing" | "malformed" | "invalid";
    };

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** Validate a parsed clients.json. Error messages never include field values. */
export function parseClientRegistry(input: unknown): ClientRegistry {
  if (!Array.isArray(input))
    throw new Error("clients registry must be an array");
  const seen = new Set<string>();
  const clients = input.map((raw: unknown, i): Client => {
    const where = `clients[${i}]`;
    if (typeof raw !== "object" || raw === null)
      throw new Error(`${where}: not an object`);
    const r = raw as Record<string, unknown>;
    // A misspelled "calendars" would otherwise allow every calendar.
    if (!Object.keys(r).every((k) => KEYS.includes(k)))
      throw new Error(`${where}: unknown key`);
    if (typeof r.id !== "string" || r.id === "")
      throw new Error(`${where}: invalid id`);
    if (seen.has(r.id)) throw new Error(`${where}: duplicate id`);
    seen.add(r.id);
    if (
      typeof r.tokenHash !== "string" ||
      !/^[0-9a-f]{64}$/.test(r.tokenHash)
    ) {
      throw new Error(`${where}: tokenHash must be a lowercase hex SHA-256`);
    }
    if (
      !Array.isArray(r.scopes) ||
      !r.scopes.every((s) => SCOPES.includes(s))
    ) {
      throw new Error(`${where}: invalid scopes`);
    }
    const base = {
      id: r.id,
      tokenHash: r.tokenHash,
      scopes: r.scopes as Scope[],
    };
    if (r.calendars === undefined) return base;
    if (
      !Array.isArray(r.calendars) ||
      !r.calendars.every((c) => typeof c === "string")
    ) {
      throw new Error(`${where}: calendars must be an array of strings`);
    }
    return { ...base, calendars: r.calendars as string[] };
  });
  return { clients };
}

export async function loadClientRegistry(
  path: string,
): Promise<ClientRegistry> {
  const text = await readFile(path, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // JSON.parse quotes the text in its message.
    throw new Error("clients registry is not valid JSON");
  }
  return parseClientRegistry(parsed);
}

/** Authenticate an `Authorization: Bearer <token>` header value. */
export function authenticate(
  registry: ClientRegistry,
  header: string | undefined,
): AuthResult {
  if (header === undefined || header === "")
    return { ok: false, reason: "missing" };
  const m = /^bearer +(\S+)$/i.exec(header);
  if (!m?.[1]) return { ok: false, reason: "malformed" };
  const presented = Buffer.from(hashToken(m[1]), "hex");
  let found: Client | undefined;
  // Compare against every client (no early exit) to avoid timing leaks.
  for (const c of registry.clients) {
    if (timingSafeEqual(presented, Buffer.from(c.tokenHash, "hex"))) found = c;
  }
  return found ? { ok: true, client: found } : { ok: false, reason: "invalid" };
}

/** `calendar:write` implies `calendar:read`. */
export function hasScope(client: Client, scope: Scope): boolean {
  if (client.scopes.includes(scope)) return true;
  return scope === "calendar:read" && client.scopes.includes("calendar:write");
}

export function isCalendarAllowed(client: Client, calendarId: string): boolean {
  return (
    client.calendars === undefined || client.calendars.includes(calendarId)
  );
}

export function filterCalendars<T extends { readonly id: string }>(
  client: Client,
  calendars: readonly T[],
): T[] {
  return calendars.filter((c) => isCalendarAllowed(client, c.id));
}
