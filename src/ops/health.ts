/** What /health says (ADR-0001 D9). Pure: it reads nothing but its arguments. */
import { STALE_AFTER_MS } from "../query/query.js";
import type { SyncStatus } from "../sync/sync.js";

/** How far ahead of the clock a success may lie before it can't be trusted. */
const MAX_AHEAD_MS = 60_000;

export interface Health {
  code: 200 | 503;
  /** Served without a token: nothing about calendars may be added. */
  body: {
    status: "ok" | "stale" | "auth_failed" | "starting";
    lastSuccessfulSyncAt: string | null;
    ageSeconds: number | null;
  };
}

export function health(
  { state, lastSuccessfulSyncAt: last }: SyncStatus,
  mode: "auto" | "manual",
  now: number,
): Health {
  // Zero, not less, if the clock was set back since the sync.
  const age = last === undefined ? undefined : Math.max(0, now - last);

  const decide = (): Health["body"]["status"] => {
    if (state === "auth_failed") return "auth_failed";
    if (age === undefined) return state === "starting" ? "starting" : "stale";
    // A success far ahead means the clock was set back: its age is unknown.
    const ahead = (last as number) - now > MAX_AHEAD_MS;
    // In manual mode age only says that nobody asked.
    const stale =
      mode === "auto" ? age > STALE_AFTER_MS || ahead : state === "error";
    return stale ? "stale" : "ok";
  };

  const status = decide();
  return {
    code: status === "ok" ? 200 : 503,
    body: {
      status,
      lastSuccessfulSyncAt:
        last === undefined ? null : new Date(last).toISOString(),
      ageSeconds: age === undefined ? null : Math.floor(age / 1000),
    },
  };
}
