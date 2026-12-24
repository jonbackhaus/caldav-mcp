/**
 * SQLite cache of calendars and their raw iCalendar resources (ADR-0001 D8).
 *
 * The cache is never a source of truth: a file with another schema version is
 * emptied and re-synced. The audit log of D12 therefore must not live here.
 *
 * Times are epoch milliseconds.
 */
import { chmodSync, closeSync, existsSync, openSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { CalendarInfo, Resource, ResourceRef } from "../caldav/client.js";

/** Bump on any change to SCHEMA. */
const SCHEMA_VERSION = 1;

const SCHEMA = `
  CREATE TABLE calendars (
    id TEXT NOT NULL PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('calendar', 'subscription')),
    name TEXT NOT NULL,
    color TEXT,
    ctag TEXT,
    sync_token TEXT,
    last_synced_at INTEGER,
    last_error TEXT
  ) STRICT;
  CREATE TABLE resources (
    calendar_id TEXT NOT NULL REFERENCES calendars (id) ON DELETE CASCADE,
    href TEXT NOT NULL,
    etag TEXT NOT NULL,
    ics TEXT NOT NULL,
    uid TEXT,
    PRIMARY KEY (calendar_id, href)
  ) STRICT;
`;

/** What the cache keeps of a listing. Notably not feedUrl, which is secret. */
export type CalendarListing = Pick<
  CalendarInfo,
  "id" | "kind" | "name" | "color"
>;

export interface CachedCalendar extends CalendarListing {
  /** The ctag and token that the stored resources correspond to. */
  ctag: string | undefined;
  syncToken: string | undefined;
  lastSyncedAt: number | undefined;
  lastError: string | undefined;
}

export interface CachedResource extends Resource {
  calendarId: string;
  uid: string | undefined;
}

export interface SyncBatch {
  upserts: readonly (Resource & { uid?: string | undefined })[];
  deletes: readonly string[];
  /** Replaces the stored token. */
  syncToken: string | undefined;
  /**
   * Replaces the stored ctag. Leave undefined while changes are still to come,
   * so the next check sees a difference and continues.
   */
  ctag: string | undefined;
  /**
   * When the calendar became up to date. Undefined for an intermediate step:
   * lastSyncedAt and lastError then stay as they are.
   */
  syncedAt: number | undefined;
  /** `upserts` is everything there is: remove all other resources. */
  full: boolean;
}

export type Cache = ReturnType<typeof openCache>;

/** Creates the file, and narrows any that exist, to owner-only access. */
function restrict(path: string): void {
  closeSync(openSync(path, "a", 0o600));
  // SQLite gives new -wal and -shm files the mode of the database file.
  for (const file of [path, `${path}-wal`, `${path}-shm`]) {
    if (existsSync(file)) chmodSync(file, 0o600);
  }
}

export function openCache(path: string) {
  restrict(path);
  const db = new DatabaseSync(path);

  function transaction(work: () => void): void {
    db.exec("BEGIN IMMEDIATE");
    try {
      work();
      db.exec("COMMIT");
    } catch (e) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // SQLite already rolled back; keep the original error.
      }
      throw e;
    }
  }

  // Off while dropping, so that the order of the drops doesn't matter.
  db.exec("PRAGMA foreign_keys = OFF; PRAGMA journal_mode = WAL");
  if (
    db.prepare("PRAGMA user_version").get()?.user_version !== SCHEMA_VERSION
  ) {
    transaction(() => {
      const old = db
        .prepare(
          `SELECT type, name FROM sqlite_schema
           WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite~_%' ESCAPE '~'`,
        )
        .all();
      for (const { type, name } of old) {
        db.exec(`DROP ${type} "${String(name).replaceAll('"', '""')}"`);
      }
      db.exec(`${SCHEMA} PRAGMA user_version = ${SCHEMA_VERSION}`);
    });
  }
  db.exec("PRAGMA foreign_keys = ON");

  /** Runs an UPDATE of one calendar, whose id is the last parameter. */
  function updateCalendar(
    sql: string,
    id: string,
    ...values: (string | number | null)[]
  ): void {
    if (db.prepare(sql).run(...values, id).changes === 0) {
      throw new Error(`Unknown calendar: ${id}`);
    }
  }

  function markSynced(calendarId: string, at: number): void {
    updateCalendar(
      "UPDATE calendars SET last_synced_at = ?, last_error = NULL WHERE id = ?",
      calendarId,
      at,
    );
  }

  return {
    /**
     * Makes the set of calendars match a complete listing. The listed ctag and
     * sync token are ignored: only applySync records them, together with the
     * resources they describe.
     */
    syncCalendars(listing: readonly CalendarListing[]): void {
      transaction(() => {
        db.prepare(
          "DELETE FROM calendars WHERE id NOT IN (SELECT value FROM json_each(?))",
        ).run(JSON.stringify(listing.map((c) => c.id)));
        const upsert = db.prepare(
          `INSERT INTO calendars (id, kind, name, color) VALUES (?, ?, ?, ?)
           ON CONFLICT (id) DO UPDATE SET
             kind = excluded.kind, name = excluded.name, color = excluded.color`,
        );
        for (const c of listing) {
          upsert.run(c.id, c.kind, c.name, c.color ?? null);
        }
      });
    },

    /** Stores one step of a sync, completely or not at all. */
    applySync(calendarId: string, batch: SyncBatch): void {
      transaction(() => {
        updateCalendar(
          "UPDATE calendars SET sync_token = ?, ctag = ? WHERE id = ?",
          calendarId,
          batch.syncToken ?? null,
          batch.ctag ?? null,
        );
        if (batch.syncedAt !== undefined)
          markSynced(calendarId, batch.syncedAt);
        if (batch.full) {
          db.prepare(
            `DELETE FROM resources WHERE calendar_id = ?
             AND href NOT IN (SELECT value FROM json_each(?))`,
          ).run(calendarId, JSON.stringify(batch.upserts.map((r) => r.href)));
        }
        const remove = db.prepare(
          "DELETE FROM resources WHERE calendar_id = ? AND href = ?",
        );
        for (const href of batch.deletes) remove.run(calendarId, href);
        const upsert = db.prepare(
          `INSERT INTO resources (calendar_id, href, etag, ics, uid)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (calendar_id, href) DO UPDATE SET
             etag = excluded.etag, ics = excluded.ics, uid = excluded.uid`,
        );
        for (const r of batch.upserts) {
          upsert.run(calendarId, r.href, r.etag, r.ics, r.uid ?? null);
        }
      });
    },

    /** A check succeeded: the stored resources are current as of `at`. */
    markSynced,

    /** `message` is stored as is, so it must hold no URL or credential. */
    recordError(calendarId: string, message: string): void {
      updateCalendar(
        "UPDATE calendars SET last_error = ? WHERE id = ?",
        calendarId,
        message,
      );
    },

    calendars(): CachedCalendar[] {
      return db
        .prepare("SELECT * FROM calendars ORDER BY id")
        .all()
        .map((row) => ({
          id: row.id as string,
          kind: row.kind as CalendarInfo["kind"],
          name: row.name as string,
          color: (row.color as string | null) ?? undefined,
          ctag: (row.ctag as string | null) ?? undefined,
          syncToken: (row.sync_token as string | null) ?? undefined,
          lastSyncedAt: (row.last_synced_at as number | null) ?? undefined,
          lastError: (row.last_error as string | null) ?? undefined,
        }));
    },

    /** What is stored of one calendar, for comparing with a server listing. */
    etags(calendarId: string): ResourceRef[] {
      return db
        .prepare(
          "SELECT href, etag FROM resources WHERE calendar_id = ? ORDER BY href",
        )
        .all(calendarId)
        .map((row) => ({ href: row.href as string, etag: row.etag as string }));
    },

    resources(calendarIds: readonly string[]): CachedResource[] {
      return db
        .prepare(
          // As a BLOB: Node 22 ends TEXT at the first NUL when reading.
          `SELECT calendar_id, href, etag, CAST(ics AS BLOB) AS ics, uid
           FROM resources
           WHERE calendar_id IN (SELECT value FROM json_each(?))
           ORDER BY calendar_id, href`,
        )
        .all(JSON.stringify(calendarIds))
        .map((row) => ({
          calendarId: row.calendar_id as string,
          href: row.href as string,
          etag: row.etag as string,
          ics: Buffer.from(row.ics as Uint8Array).toString(),
          uid: (row.uid as string | null) ?? undefined,
        }));
    },

    close(): void {
      db.close();
    },
  };
}
