# ADR-0001: Calendar broker architecture

- **Status:** Ratified 2026-12-23. Decisions that depended on how iCloud behaves
  rest on the findings in `docs/spike-0001-icloud-caldav.md`.
- **Date:** 2026-11-19
- **Open on purpose:** transport security for write-capable tokens (D11, D12),
  before any write tool ships; how webcal events fill `etag` and `href` (D13),
  when that part is built. Calendars shared *to* the account are meant to work
  but are untested, because none exist yet.

## Context

Several local projects need calendar data. `meal-planner` reads it through
`native/ekreader`, a signed Swift helper on macOS EventKit. That path depends on
a TCC "Calendars" grant, which OS upgrades void (macOS 27.2 did; the planner
degraded silently for weeks). Every new EventKit consumer would inherit the same
problem.

All calendars live in iCloud under one Apple ID. iCloud exposes them over
CalDAV (`caldav.icloud.com`) with an app-specific password. That password
**cannot be scoped**: it grants full read/write to every calendar and to
contacts. So any access control has to be enforced by whatever holds it.

Settled by the brief: iCloud CalDAV is the source; access is read-only first
with a designed-in path to CRUD; it is self-hosted on the LAN (R630 preferred,
Mac container as fallback); we build it rather than adopt `ox-mcp`.

## Decision

### D1. Shape: one broker process, the only holder of the iCloud credential

```
 agents / bots ──bearer token──▶ ┌──────────────── broker ────────────────┐
 (MCP clients)                   │ auth+scope ─▶ tools ─▶ query engine     │
                                 │                         │  (expand RRULE)│
 meal-planner ──bearer token──▶  │                         ▼               │
                                 │ /health ◀── sync loop ─▶ SQLite cache   │
                                 └───────────────│─────────────────────────┘
                                                 ▼ app-specific password
                                         caldav.icloud.com
```

- Clients never see the app-specific password. A leaked client token gives at
  most that client's scopes and calendars, and it can be revoked alone.
- The broker never touches CardDAV/contacts.
- The core (sync, cache, query, recurrence expansion) knows nothing about MCP.
  Transports are thin adapters over it, which keeps D2's REST question cheap
  to answer either way.

### D2. Transport: MCP over Streamable HTTP — **decided 2026-11-19: MCP-only**

The official `@modelcontextprotocol/sdk` server with the Streamable HTTP
transport, in **stateless** mode (no session affinity; each request carries its
bearer token). That serves LLM agents directly.

Open question: deterministic consumers like meal-planner can either
(a) use the MCP client SDK and call tools (meal-planner already depends on the
SDK), or (b) call a small REST/JSON endpoint (`GET /v1/events?...`) that runs
the same core with the same auth.
**Decided: (a) MCP-only for v1.** One surface to secure and test. Tools
return `structuredContent` with a declared `outputSchema`, so programmatic
callers get typed JSON, not prose. Add REST later only if a consumer can't
reasonably speak MCP.

### D3. Auth and scopes — **decided 2026-11-23**

- **Per-client static bearer tokens**, not MCP's OAuth 2.1 flow. Every client
  is a headless bot on the LAN; an OAuth authorization server adds a lot of
  moving parts and no security for that case. The SDK's bearer-auth hook lets
  us adopt OAuth later without changing tools.
- Tokens are random 256-bit values. The broker stores only a **SHA-256 hash**
  per client, in a client registry file
  (`clients.json`: `id`, `tokenHash`, `scopes`, `calendars`). The plaintext
  lives in each client's own 1Password item. Comparison is constant-time.
- **Scopes:** `calendar:read`, and later `calendar:write` (which implies read).
  Every tool declares the scope it needs, and the tool list a client sees is
  filtered to what it holds. A write tool simply doesn't exist for a read-only
  client.
- **Calendar allowlist (optional, per client):** if set, the client can't see
  calendars outside it at all, in `list_calendars` or any query. It is a hard
  filter applied in the core, not in each tool.
  Open sub-question: key the allowlist by **calendar ID** (the stable CalDAV
  collection URL; renaming a calendar doesn't widen or break access) or by
  **display name** (what meal-planner's config already uses).
  **Decided:** store IDs. The config tool accepts names and resolves
  them to IDs once, and `list_calendars` shows both.
- Unauthenticated: only `/health`, which reveals no calendar names or content.

### D4. Event schema — **decided 2026-11-23 (with D5)**

One JSON shape returned by every read tool. Each **occurrence** of a recurring
event is a separate item, so consumers never see RRULEs unless they ask.

```ts
interface BrokerEvent {
  // identity
  calendarId: string;          // stable collection id (URL path)
  calendarName: string;        // display name at time of read
  uid: string;                 // iCalendar UID (series id)
  recurrenceId: string | null; // ISO instant of the original occurrence; null for non-recurring
  // when
  allDay: boolean;
  start: string;               // allDay: "YYYY-MM-DD"; else ISO-8601 with offset, e.g. "2026-11-19T18:00:00-06:00"
  end: string;                 // exclusive; same format as start
  timeZone: string | null;     // IANA TZID of the source event, null for floating/all-day
  // what
  title: string;               // SUMMARY, "" if absent
  status: "confirmed" | "tentative" | "canceled"; // missing STATUS -> "confirmed"
  location: string | null;
  description: string | null;
  url: string | null;
  // write-pathway handles (present now so v2 is additive)
  href: string;                // resource URL of the containing .ics
  etag: string;                // for If-Match on update/delete
}
```

- **meal-planner mapping** is mechanical: `start/end -> Date`; all-day dates
  are interpreted in the reference timezone (D6); the rest map 1:1.
- Attendees/organizer/alarms/attachments are left out of v1. They are
  additive later and are the riskiest fields for privacy.
- `etag` belongs to the whole resource, so every occurrence of a series shares
  it. That is correct: an If-Match write replaces the whole resource.

### D5. Query semantics

- `list_events({ start, end, calendarIds?, calendarNames?, includeCanceled? })`:
  returns occurrences that **overlap** `[start, end)`. An event with
  `end > start_q && start < end_q` is included, so in-progress events count.
  All-day events overlap the dates they cover in the reference timezone.
- Canceled occurrences are **included by default** (meal-planner treats status
  as data, not a filter). An EXDATE'd occurrence doesn't exist at all; it is
  not reported as canceled.
- Results are sorted by `start`, then `calendarId`, then `uid`. A window wider
  than a configured maximum (default 366 days) is rejected.
- **An unreadable event never fails the query** (decided 2026-12-23).
  Everything else is returned, with a warning that names the calendar and the
  number of unreadable events, and nothing of their content. The unit is one
  event, meaning one UID with its overrides: one webcal feed holds many, and
  one bad event doesn't hide the others. Only a text whose structure can't be
  read at all counts as a single unreadable event. Work limits (D7) still
  apply, and whatever they cut off is counted. A damaged part of a calendar that
  isn't an event counts too, since it may have hidden one.
- An event without duration that starts exactly at `start` is included.
- An empty `calendarIds` or `calendarNames` list selects nothing. The MCP tool
  rejects such a list with an error instead (decided 2026-12-24): an empty
  result would read as "no events".
- `get_event({ calendarId, uid, start, recurrenceId? })` re-reads one
  occurrence that `list_events` returned. It answers `event` (or `null`) with
  `asOf`, `stale` and `warnings`, so "gone" can be told from "unreadable", and
  never picks one of several matches.
- Every response carries `warnings`: `unreadable_events` with a `count`, or
  `not_synced` for a calendar that was never synced, each with `calendarId` and
  `calendarName`; or `missing_calendar`, as follows.
- **An allowlisted calendar that isn't in the cache is warned about** (decided
  2026-12-24): it may have been deleted, recreated under a new id, or mistyped
  in `clients.json`, hold no events (a reminders list), or not be synced yet.
  The warning is
  `missing_calendar` with only a `calendarId`, as there is no name to give.
  Every tool carries it, `list_calendars` too, whatever calendars the request
  selects, and `stale` is then true. It names only the client's own allowlist
  entries. Asking for such a calendar is still the error "unknown calendar", as
  for a hidden or nonexistent one.
- Every response also carries `asOf` and `stale: boolean`, so freshness is
  visible per call, not only on `/health`. `asOf` is the oldest last successful
  sync among the queried calendars, or `null` if none of them has synced.
  `stale` is true if any queried calendar has a sync error or was never synced,
  or, in `auto` mode only (D8), was last synced more than 30 minutes ago. A
  subscription that was never synced only gets the warning, because feeds are
  not fetched yet and every answer would otherwise be stale. If the client can
  see no calendar at all, as before the first sync, `stale` is true and `asOf`
  is `null` (amended 2026-12-24), so that nothing never reads as a free
  schedule.

### D6. Time zones — **decided 2026-11-19: `America/New_York`**

All-day and floating events have no zone, so the broker needs a **reference
timezone** to place them on the timeline for overlap queries and Date
conversion. **Decided:** one broker-wide IANA zone in config, default
`America/New_York`, with no per-client override in v1. Zoned events are
converted using their own VTIMEZONE (read per resource, never registered
globally), falling back to the IANA database by TZID. Output offsets are in the event's
own zone.

### D7. Recurrence — **decided 2026-12-23: client-side expansion**

- Expand **in the broker**: RRULE/RDATE, EXDATE, and RECURRENCE-ID overrides
  (moved instances, per-instance status changes such as a canceled occurrence),
  honoring each resource's VTIMEZONE.
- **`ical.js` only parses; the rule engine is our own** (amended 2026-12-24).
  Its iterator returns wrong instances for some valid rules without an error: a
  yearly February 29 event lands on March 1, and BYSETPOS is ignored in some
  rules. Over all 6,495 real events both engines gave identical results for
  2021 to 2027.
- **DTSTART is always an occurrence**, even if it doesn't match its own rule
  (decided 2026-12-24). RFC 5545 counts it as the first instance but leaves the
  rest undefined.
- An event that can't be expanded completely is counted as unreadable (D5),
  never returned in part.
- We don't use CalDAV `<C:expand>`. iCloud supports it but silently stops at
  about 50 occurrences per series (spike S5); up to that point it agreed with
  ical.js on every occurrence compared. The cache stores **raw resources** and
  expands at query time, so arbitrary windows work with no re-sync.
- A `TZID` without a usable VTIMEZONE is resolved by name, including Apple's
  `GMT-0400` style names, which are not IANA zones.
- Correctness is pinned by a fixture suite (synthetic `.ics`) covering weekly
  with EXDATE, moved instance, canceled instance, `THISANDFUTURE` splits, DST
  transitions, all-day multi-day, floating times, and `UNTIL`/`COUNT`.

### D8. Cache and sync — **decided 2026-12-23: automatic by default, manual optional**

- **SQLite** cache (`node:sqlite`, built into Node ≥ 22.13, so there is no
  native module to compile; fall back to `better-sqlite3` if it misbehaves).
  Tables: `calendars` (id, name, color, ctag, sync_token, last_synced_at,
  last_error) and `resources` (calendar_id, href, etag, ics, uid). It holds raw
  iCalendar; expansion happens on read.
- **Checking for changes:** list the calendar home once; that single request
  returns every calendar's `getctag`. For each one that changed, run
  `sync-collection` (RFC 6578) with the stored sync-token, then
  `calendar-multiget` for the changed resources. If the token is rejected (403
  with `valid-sync-token`), do a full ETag diff: `PROPFIND` hrefs+etags, then
  multiget only what changed.
- **Never use `calendar-query` to find out what exists:** iCloud silently leaves
  events out of it (spike S6).
- **Daily reconcile:** once a day, compare a full ETag listing with the cache,
  to catch anything the incremental path missed.
- **Retention:** keep **all** resources (about 16 MB today). Expansion is
  bounded by the query window, not by storage.
- **Sync mode**, one broker-wide setting:
  - **`auto` (default):** check iCloud every 5 minutes, with jitter, and refresh
    webcal feeds (D13) every 10 minutes.
  - **`manual`:** no background schedule. A query first runs the same check
    (about 0.14 s when nothing changed), then answers. Queries within 1 minute
    of the last check use the cache, and simultaneous queries share one check.
    The initial full sync (about 45 s) still runs at startup, and the daily
    reconcile runs with the first query after it falls due. If the check
    fails, the query is answered from the cache with `stale: true`, also when
    the failure can't be written to the cache, as on a full disk (2026-12-24).
- **Backoff:** on 429 or 5xx, honor `Retry-After`; otherwise back off
  exponentially up to 30 minutes. Never check more than once a minute. A
  calendar that fails on its own backs off alone while the others keep syncing;
  a 429, a 401 or a failed home listing holds back every calendar. A listing
  that names no calendar at all also fails the check, and the cache is kept and
  marked with the error instead of emptied (2026-12-24).
- If iCloud is unreachable, reads keep serving the cache, with `stale: true`.
- Auth failure (revoked app-specific password, 401) is its own state. Retrying
  won't fix it, so it goes straight to `/health` as `auth_failed` and is
  retried only once an hour.

### D9. Observability — **decided 2026-11-19: healthchecks.io push**

- `GET /health`: `200 {status:"ok", lastSuccessfulSyncAt, ageSeconds}`, or
  `503` with `status: "stale" | "auth_failed" | "starting"` once the age passes
  a threshold. It is meant for an external uptime checker that pages a human,
  because a log line paged nobody in meal-planner. It also answers `stale` when
  no sync has ever succeeded and the last attempt failed (2026-12-24).
- Stale threshold: 30 min (6 missed syncs). Structured JSON
  logs to stdout. Never log tokens, passwords, or event content beyond
  ids/counts.
- **Paging: healthchecks.io dead-man's switch.** After each successful full
  sync pass the broker pings a healthchecks.io check URL (kept in 1Password).
  If the pings stop, for any reason (stale sync, `auth_failed`, crashed
  broker, host down), healthchecks.io alerts a human. On `auth_failed` the
  broker also pings the check's `/fail` endpoint so the alert fires at once.
  The ping carries no calendar data. `/health` stays as the local diagnostic.
- **Webcal feeds get their own healthchecks.io check** (decided 2026-12-23),
  which alerts after 6 hours without a successful refresh of every allowlisted
  feed. A feed outage is noticed but doesn't look like an iCloud failure.
- **In `manual` sync mode (D8) silence never pages**, because it would only mean
  that nobody asked. The regular success pings are off, and age alone doesn't
  count as stale on `/health`. Other failures show up as `stale` in responses
  and on `/health`.
- **A rejected password pages in both modes** through `/fail`: it is a definite
  failure, not a missed schedule. In `manual` mode it is noticed at the next
  query that checks iCloud. Once a login works again, one success ping clears
  the alert, so in that mode the check needs a long period to keep that ping
  from starting a countdown to a false alarm. That ping is also sent after the
  first working login of each start (2026-12-24): a new password needs a
  restart, which forgets that an alert was open.

### D10. Secrets

The app-specific password, Apple ID and healthchecks.io URLs live in one
**1Password Environment**, `caldav-mcp`, and reach the broker as environment
variables through `op run --environment <ID>`. Values are stored in the
Environment itself, so there is no vault, item or `op://` reference to manage.
Each deployment host gets its own service account that can only read that
Environment, so one can be revoked without affecting others. The client registry
holds only token hashes, so it isn't secret. Startup fails fast and loudly if the
credential is empty, so a missing secret is never treated as a sync error.

### D11. Hosting — **decided 2026-11-19: R630 container, plain HTTP on the LAN**

- A single OCI container (Node 22 slim), with the SQLite file on a volume.
  Run it on the **R630** (preferred, no macOS dependency) with a restart
  policy. The same image runs on the Mac container host as fallback.
- **Transport: plain HTTP on the trusted LAN.** Accepted risk: anything on
  the LAN segment can sniff a client token. Mitigations: tokens are scoped
  and read-only, each one can be revoked alone, and the broker is not
  exposed beyond the LAN (no port forward). Revisit TLS (Caddy + internal CA)
  or Tailscale **before `calendar:write` ships** (D12).

### D12. CRUD pathway (not built in v1)

Adding writes is additive, with no architectural change:

- New tools `create_event`, `update_event`, `delete_event` that require
  `calendar:write` and respect the calendar allowlist.
- Every update/delete sends **`If-Match: <etag>`**. A 412 comes back to the
  caller as a conflict with the current version; there is no blind overwrite.
  Creates use `If-None-Match: *` and a broker-generated UUID UID.
- Writes go **straight to iCloud**, then trigger an immediate sync of that
  calendar. The cache is never a source of truth.
- An **append-only audit log** (SQLite table: who, tool, calendar, uid, before
  etag, after etag, outcome) plus a `dryRun` flag that returns the iCalendar
  that would be sent.
- Recurring-series edits (this instance, this and future, all) need their own
  ADR before write tools ship.

### D13. Webcal subscriptions — **decided 2026-12-23: the broker fetches the feeds**

iCloud lists subscribed calendars but serves none of their events (spike S3).
Without a separate fetch they would look empty, a silent failure.

**Decided:** the broker downloads the `.ics` feed of each subscription itself.

- **Only allowlisted subscriptions** are fetched. The feed URL comes from
  iCloud (`cs:source`), so there is no second place to configure it.
- **iCloud credentials are never sent to a feed's host.** Feed URLs can contain
  access tokens, so they are secrets: never logged, never in error messages.
- **Freshness is tracked per feed.** If a feed is down, that calendar is
  served from the cache as `stale`, not empty, and iCloud calendars are
  unaffected.
- Feeds may offer no `ETag` or `Last-Modified` (the one tested doesn't), so a
  change is detected by comparing content with the previous copy.

The refresh interval is in D8 and alerting in D9. Feed events have no `etag` or
`href` of their own, so how they fill those `BrokerEvent` fields (D4) is settled
when this is built.

## Consequences

- **Good:** no TCC, signing, or macOS in the calendar path; one place to
  enforce read-only; fast cached reads; staleness is visible and pageable.
- **Cost:** we own recurrence/timezone correctness. That is the largest risk,
  and the fixture suite in D7 is how we contain it.
- **Cost:** another long-running service to deploy and monitor.
- **Cost:** a second, small sync path for webcal feeds (D13).
- **Accepted risk:** client tokens cross the LAN in cleartext (D11). That is
  tolerable for read-only scopes, and must be revisited before write.
- **Risk:** iCloud CalDAV behavior is undocumented and can fail silently: it
  omits events from `calendar-query`, truncates `<C:expand>`, and serves no
  events for subscriptions (spike S3, S5, S6). The design avoids all three, and
  the daily reconcile (D8) is there to catch what we haven't found.

## Alternatives considered

- **Keep EventKit (`ekreader`) per project:** rejected; the TCC fragility is
  the reason this project exists.
- **Adopt `Rheopyrin/ox-mcp`:** rejected; it is mail-first, immature,
  single-user, with no per-client auth or scoping. It may be read for CalDAV
  reference.
- **Give each client the app-specific password and a CalDAV library:**
  rejected; it can't be scoped, so every bot would hold full read/write to
  calendars and contacts.
- **No cache (proxy every read to iCloud):** rejected; it is slower, risks rate
  limits, and is unavailable whenever iCloud is.
