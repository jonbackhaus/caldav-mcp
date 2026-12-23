# Spike 0001: iCloud CalDAV, read-only

**Goal:** retire the unknowns ADR-0001 marks **[spike]** before the cache and
recurrence design is frozen. It is throwaway exploration code under `spike/`,
not product code. Its outputs are findings written into this document and
synthetic fixtures for the test suite.

## Ground rules

- **Read-only, enforced in code.** The spike uses a fetch wrapper that throws
  on any method other than `PROPFIND`, `REPORT`, `GET`, or `OPTIONS`. The
  wrapper runs before any request leaves the process.
- **Credentials via 1Password only:**
  `op run --environment <ID> -- node spike/<step>.ts`, where the 1Password
  Environment `caldav-mcp` holds `ICLOUD_APPLE_ID` and `ICLOUD_APP_PASSWORD`
  (find its ID with `op environment list`). The script exits non-zero if either
  is empty. Nothing is printed except redacted values. Node runs the TypeScript
  directly, which needs 22.18 or later.
- **Real data stays local:** raw responses go to `spike/out/` (gitignored).
  Findings in this doc use counts, shapes, and redacted names. Fixtures
  derived from real events are rewritten with synthetic titles, places, and
  UIDs before they are committed.
- **Gentle on iCloud:** requests are sequential, with at most 1 per second.
  Stop on the first 429 and record it.

## Steps

Each step is a bead under the spike epic, and each records findings here.

| # | Question | Method | Done when |
|---|----------|--------|-----------|
| S0 | Auth and discovery work | tsdav `createDAVClient` (Basic auth) → `current-user-principal` → `calendar-home-set`. Record the partition host (`pNN-caldav.icloud.com`) and any redirects. | Principal and home URLs resolved; a wrong password yields a clean 401 that we record |
| S1 | Which collections exist | `fetchCalendars`; dump displayname, resourcetype, `supported-calendar-component-set` (VEVENT vs VTODO/Reminders), ctag, color, `current-user-privilege-set` | Table of collections compared with the calendars you expect to see |
| S2 | Shared calendars | Identify calendars shared *to* this Apple ID among S1 results (owner/`CS:shared` props, privilege set). You confirm which family calendars you expect; we try reading one you know is **not** shared and expect a 403/404 | Answer: whether shared-to-me calendars are visible, and with what privileges; whether unshared ones are unreachable |
| S3 | Subscribed (webcal) calendars | Look for `CS:subscribed` resourcetypes / `CS:source` hrefs in the home set. If they're absent, list the subscriptions you have in Calendar.app and check whether their ICS URLs are fetchable directly | Answer plus a recommendation: ignore them, fetch the ICS URL in the broker, or out of scope |
| S4 | Sync primitives | For one calendar: read `getctag` and `sync-token`; run `sync-collection` with an empty token, then the returned token (expect no changes); you edit one event in Calendar.app; run the token again; also test an invalid token | Which of ctag / sync-collection / ETag-diff iCloud honors; how a changed or deleted resource shows up; how token expiry looks |
| S5 | Recurrence and time zones | You name 3–5 real recurring events that include a **moved** instance, a **canceled/deleted** instance, an all-day multi-day event, and ideally a DST-crossing series. Fetch the raw `.ics`, expand a 90-day window with ical.js, compare against Calendar.app, and compare against a server-side `<C:expand>` calendar-query | ical.js expansion matches Calendar.app on every case; we know whether `<C:expand>` works on iCloud and how cancellations are encoded (EXDATE vs RECURRENCE-ID with `STATUS:CANCELLED`); scrubbed fixtures exist for each case |
| S6 | Rate limits and failures | Time a full-sync pass over every calendar; record latency, payload size, any 429/503 and `Retry-After`; test a bad password (401 body/headers) | Numbers to set the sync cadence (ADR D8) and the backoff policy |

## What I need from you

1. The Apple ID and an app-specific password, entered by you in the 1Password
   Environment `caldav-mcp`. Be at the machine to approve the `op` prompt;
   attended runs need no service account. For runs without the prompt, use a
   service account that can read only this Environment, with its token in the
   macOS Keychain, and set it per command:
   `OP_SERVICE_ACCOUNT_TOKEN=$(security find-generic-password -s caldav-mcp-op-token -w)`.
2. The list of calendars you **expect** to see (S1), which ones are shared to
   you by someone else (S2), and any webcal subscriptions you rely on (S3).
3. For S4, one throwaway event you're happy for me to ask you to edit.
4. For S5, a few recurring events, by title, with known moved and canceled
   instances.

## Findings

### S0: auth and discovery (2026-12-23)

**Works.** Basic auth with an app-specific password resolves the principal and
the calendar home through tsdav `createAccount`.

| Request | Result |
|---------|--------|
| `PROPFIND caldav.icloud.com/.well-known/caldav` | 207, no redirect |
| `GET caldav.icloud.com/.well-known/caldav` | 400, empty body (tsdav's fallback; harmless) |
| `PROPFIND caldav.icloud.com/` | 207, `current-user-principal` = `/<id>/principal/` |
| `PROPFIND caldav.icloud.com/<id>/principal/` | 207, `calendar-home-set` = `https://pNN-caldav.icloud.com/<id>/calendars/` |
| `PROPFIND caldav.icloud.com/` with a wrong password | 401, empty body |

- **No HTTP redirects.** The partition host appears only as an absolute URL in
  `calendar-home-set`, so the client must send credentials to
  `*.icloud.com`, not just to `caldav.icloud.com`.
- **The 401 is clean:** `WWW-Authenticate: Basic realm="MMCalDav",
  X-MobileMe-AuthToken realm="MMCalDav"`, no `Retry-After`. One attempt only;
  behavior after repeated failures is untested.
- **Latency:** 86 to 777 ms per request, four requests in total. No 429s.

### S1: collections (2026-12-23)

**Works.** One `PROPFIND` with `Depth: 1` on the calendar home (233 ms) returns
16 collections besides the home itself. All three calendars the user expects
are there: two regular calendars and one webcal subscription.

| Kind | Count | `resourcetype` | Components |
|------|-------|----------------|------------|
| Event calendars | 6 | `calendar` (2 also `shared-owner`) | VEVENT |
| Reminders lists | 4 | `calendar` (1 also `shared-owner`) | VTODO |
| Webcal subscriptions | 3 | `subscribed`, **without** `calendar` | VEVENT |
| Scheduling inbox, outbox, notifications | 3 | `schedule-inbox`, `schedule-outbox`, `notification` | mixed |

- **Subscriptions are visible**, with a `cs:source` href and read-only event
  privileges. tsdav's `fetchCalendars` drops them because they lack the
  `calendar` resource type, so the broker needs its own listing. Whether iCloud
  serves their events is for S3. Treat `cs:source` as a secret: feed URLs can
  contain access tokens.
- **Filter on type and component:** keep `calendar` or `subscribed` collections
  that support VEVENT. Component alone would let the scheduling inbox and
  outbox through.
- **Sync properties:** every event calendar and subscription returns `getctag`
  and `sync-token`, and advertises the `sync-collection`, `calendar-query` and
  `calendar-multiget` reports.
- **Nothing is shared *to* this account.** Every collection is owned by it;
  `shared-owner` marks calendars it shares out, and those also expose the
  invitees through `cs:invite`. S2 therefore has no shared-to-me calendar to
  test yet.

### S3: webcal subscriptions (2026-12-23)

**iCloud lists subscriptions but does not serve their events.** The same
requests on a regular calendar returned everything, so the query itself is sound.

| Request | Subscription A | Subscription B | Regular calendar |
|---------|----------------|----------------|------------------|
| `PROPFIND` `Depth: 1`, members | 0 | 0 | 1470 |
| `calendar-query`, all VEVENTs | 0 | 0 | 1470 (1481 VEVENTs) in 3.0 s |
| `calendar-query`, next 90 days | 0 | 0 | 9 in 0.2 s |

- For a subscription, `calendar-query` returns only the collection itself, with
  a 404 for `calendar-data`. That entry must not be counted as an event.
- iCloud stores the subscription's name and feed URL (`cs:source`). Calendar
  apps apparently fetch the feed themselves.
- A `getctag` or `sync-token` on a subscription therefore says nothing about
  whether the feed's events changed.
- **Fetching a feed directly works.** One `GET` of the `cs:source` URL, with no
  credentials, returned 200 and a valid `text/calendar` body (803 bytes, 2
  all-day events, 2.0 s). It has no `ETag`, `Last-Modified` or `DTSTAMP`, and
  suggests a 10-minute refresh (`REFRESH-INTERVAL`).

**Decision:** the broker fetches the feeds of allowlisted subscriptions itself.
See ADR-0001 D13.

### S4: sync primitives (2026-12-23)

**ctag, `sync-collection` and ETag diff all work**, tested on one owned
calendar with about 2,150 events and one event edited, then deleted, in
Calendar.app.

| Step | ctag | `sync-collection` | ETag diff |
|------|------|-------------------|-----------|
| Empty token (full sync) | n/a | all 2147 resources, 1.1 s | matches |
| Returned token, no changes | n/a | 0 changes, 0.14 s | n/a |
| One event edited | changed | that event with its new ETag, 0.16 s | same event |
| One event deleted | changed | that event as a `response` with status 404, 0.14 s | same event |
| Invalid token | n/a | 403 with `<valid-sync-token/>` | n/a |

- **A changed calendar also lists itself** as a 200 entry in the
  `sync-collection` response. Skip it, or it looks like an extra event.
- **An invalid token is unambiguous:** on 403 with `valid-sync-token`, drop the
  token and do a full sync. A malformed token was used; a real token expiring
  was not observed, nor how long tokens last.
- The full sync wasn't truncated at this size. Larger calendars are untested.
- The `sync-token` from `PROPFIND` equals the one a full sync returns.
- Listing all ETags takes about 1 s, against 0.14 s for an incremental
  `sync-collection`, so the ETag diff is only worth it as a fallback.

### S5: recurrence and time zones (2026-12-23)

**Expanding with ical.js is correct. iCloud's `<C:expand>` works but silently
truncates**, so it can't be relied on. Every event in three calendars was
expanded both ways and compared by UID, start, end and status.

| Window | Both agree | Only ical.js | Only iCloud |
|--------|-----------|--------------|-------------|
| 5 months, across both DST changes | 422 | 0 | 0 |
| 5.7 years | 4566 | 871 | 0 |

- **The 871 are iCloud's omissions.** It stops at roughly 50 occurrences per
  series (50 to 52 seen) with no error or marker. All 14 affected series match
  up to that point and are missing everything after it. A series on two
  weekdays hits this in about six months.
- **Moved occurrence:** a second VEVENT in the same resource, with the same UID
  and a `RECURRENCE-ID` holding the original start. Confirmed with an event
  moved in Calendar.app, plus 12 older ones.
- **"Canceled" occurrence: an `EXDATE`, not `STATUS:CANCELLED`.** Deleting one
  occurrence in Calendar.app leaves no trace except the excluded date, so the
  broker reports nothing for that day (as D5 says). No canceled override was
  found in these calendars; that case has only a synthetic fixture.
- **Time zones need a fallback by name.** Start and end can be in different
  zones. Expanded responses name a `TZID` without its `VTIMEZONE`, and ical.js
  then treats the time as floating. Apple also writes names like `GMT-0400`,
  which are not IANA zones.
- **Floating and all-day events exist** and must be placed in the reference zone
  (D6). iCloud does the same; using UTC gave wrong results at window edges.
- `RDATE` and `RANGE=THISANDFUTURE` did not occur in the two calendars checked
  for them.

Synthetic fixtures for each case are in `spike/fixtures/`.

The user checked the dates of three real series, including their skipped
occurrences, against Calendar.app: all correct.

**Decision:** expand in the broker with ical.js and don't use `<C:expand>`. See
ADR-0001 D7.

### S6: completeness, latency and limits (2026-12-23)

**`calendar-query` silently leaves out events; listing and then fetching by
address does not.** All six event calendars were synced both ways.

| Calendar | Listed | Fetched by `calendar-multiget` | Returned by `calendar-query` |
|----------|--------|-------------------------------|------------------------------|
| 1 | 134 | 134 | **133** |
| 2 | 6 | 6 | 6 |
| 3 | 3 | 3 | 3 |
| 4 | 1470 | 1470 | 1470 |
| 5 | 2147 | 2147 | **1345** |
| 6 | 2736 | 2736 | 2736 |

- The 803 omitted resources are valid VEVENTs, and the response gives no sign
  that anything is missing. A `time-range` query over their dates omits them
  too. The 802 from calendar 5 start in 2006 to 2012 and have no occurrences
  after September 2026. The cause is unknown: similar events were returned.
- `PROPFIND` and `sync-collection` agree with each other and are complete. **The
  broker must not use `calendar-query` to decide what exists.**
- S5 read its events with `calendar-query`, so its comparison excludes these.

| Operation | Requests | iCloud time | Notes |
|-----------|----------|-------------|-------|
| Full sync, everything (16 MB) | 42 | 17 s | 43 s with one request per second; batches of 200 |
| Check all calendars for changes | 1 | 0.14 s | one `Depth: 1` listing of the home returns every ctag |
| Incremental `sync-collection`, one calendar | 1 | 0.14 s | |

- **No throttling:** no 429, 503, `Retry-After` or rate-limit header in any
  step, at up to 70 requests per run and one per second. iCloud's actual limit
  was deliberately not probed.
- **Auth failure** is the clean 401 from S0. It was not repeated.

**Recommendation (for cm-5c2.1, not decided):**

- Every 5 minutes, list the home once and run `sync-collection` plus
  `calendar-multiget` only for calendars whose ctag changed.
- Once a day, compare a full ETag listing with the cache to catch drift.
- Keep all events; the whole set is 16 MB.
- On 429 or 5xx, honor `Retry-After`, otherwise back off exponentially up to 30
  minutes. On 401, report `auth_failed` and retry only hourly.
- Refresh webcal feeds every 10 minutes. Give them their own healthchecks.io
  check that alerts after 6 hours without a successful refresh, so a feed outage
  is noticed but doesn't look like an iCloud failure.
