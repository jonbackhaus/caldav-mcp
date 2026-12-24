# caldav-mcp

Self-hosted iCloud CalDAV calendar broker exposed as an MCP server.

## Configuration and secrets

Startup exits non-zero naming any missing required variable (never its value).

| Variable | Required | Default |
| --- | --- | --- |
| `ICLOUD_APPLE_ID` | yes | |
| `ICLOUD_APP_PASSWORD` | yes | |
| `CLIENT_REGISTRY_PATH` | yes | |
| `PORT` | no | `8080` |
| `DATA_DIR` | no | `/data` |
| `HEALTHCHECK_PING_URL` | no | none, so nobody is paged; an https healthchecks.io ping URL. Set but empty or blank is an error |
| `SYNC_MODE` | no | `auto` (check every 5 minutes) or `manual` (check when queried) |
| `REFERENCE_TIME_ZONE` | no | `America/New_York`; places all-day and floating events |
| `MAX_WINDOW_DAYS` | no | `366`; the widest window `list_events` accepts |

Secrets come from a 1Password Environment named `caldav-mcp`, which holds
`ICLOUD_APPLE_ID`, `ICLOUD_APP_PASSWORD` and, if used, `HEALTHCHECK_PING_URL`.
Find its ID with `op environment list`. Needs 1Password CLI 2.41 or later:

```bash
docker build -t caldav-mcp .
op run --environment <ID> -- sh -c 'docker run --rm -p 8080:8080 \
  -e ICLOUD_APPLE_ID -e ICLOUD_APP_PASSWORD -e HEALTHCHECK_PING_URL \
  -e CLIENT_REGISTRY_PATH=/etc/caldav-mcp/clients.json \
  -v "$PWD/clients.json:/etc/caldav-mcp/clients.json:ro" \
  -v caldav-data:/data caldav-mcp'
```

On a server, set `OP_SERVICE_ACCOUNT_TOKEN` to a service account that can only
read this Environment. Never commit secrets.

## Health and paging

`GET /health` (or `HEAD`, without the body) needs no token and only reports
what the broker remembers; it never contacts iCloud:

```json
{"status":"ok","lastSuccessfulSyncAt":"2026-12-24T12:00:00.000Z","ageSeconds":42}
```

| Status | Code | Meaning |
| --- | --- | --- |
| `ok` | 200 | None of the below |
| `starting` | 503 | The first check has not finished |
| `stale` | 503 | Never synced and the last attempt failed; in `auto` mode, the last success is over 30 minutes old or more than a minute in the future; in `manual` mode, the last check failed |
| `auth_failed` | 503 | iCloud rejected the password |

In `auto` mode one failed check doesn't turn `ok` into `stale`; only age does.
In `manual` mode age alone never does. The image's `HEALTHCHECK` calls this
route, so a container also shows as unhealthy for any 503.

With `HEALTHCHECK_PING_URL` set, the broker pings
[healthchecks.io](https://healthchecks.io), sending no calendar data:

| Mode | Success ping | `/fail` ping |
| --- | --- | --- |
| `auto` | After each check in which every calendar succeeded | After each check that ends in `auth_failed` |
| `manual` | Once after each start, and once after an `auth_failed`, when a login next works | As in `auto` |

A ping that isn't delivered is logged as `ping failed` and tried again after a
later check. An undelivered `/fail` is also tried again every 5 minutes, in both
modes, until it is delivered, a success replaces it or the broker stops. An
`auto` success that a later check has disproved is dropped.

Set up the check by mode:

- `auto`: period 5 minutes, grace 30 minutes.
- `manual`: the longest period the service allows, because silence there only
  means that nobody asked. A crashed broker or a dead host won't page, so watch
  `/health` too if that matters.

A new check never alerts until its first ping, so after deploying, confirm that
it shows as up.

## MCP endpoint

The broker serves MCP over Streamable HTTP at `POST /mcp`, without sessions.
Every request needs `Authorization: Bearer <token>`.

| Tool | Arguments |
| --- | --- |
| `list_calendars` | |
| `list_events` | `start`, `end`, `calendarIds?`, `calendarNames?`, `includeCanceled?` |
| `get_event` | `calendarId`, `uid`, `start`, `recurrenceId?` |

`start` and `end` are ISO-8601 date-times with seconds and `Z` or an offset.
`get_event` takes `start` as `list_events` returned it (`YYYY-MM-DD` for
all-day events). Unknown arguments and empty calendar lists are rejected. Every
answer carries `asOf` and `stale`: when `stale` is true, a missing event doesn't
mean free time.

Every answer also carries `warnings`:

| Warning | Meaning |
| --- | --- |
| `unreadable_events` | `count` events of the calendar could not be read |
| `not_synced` | The calendar was never synced |
| `missing_calendar` | The client's `calendars` list names an id that the broker can't find |

A missing calendar may have been deleted or recreated in iCloud, be mistyped,
hold no events (a reminders list), or not be synced yet. `stale` stays true until
it is found, or the list is corrected and the broker restarted.

## Clients

`CLIENT_REGISTRY_PATH` names a JSON file, read at startup:

```json
[
  {
    "id": "meal-planner",
    "tokenHash": "<SHA-256 of the token, in lowercase hex>",
    "scopes": ["calendar:read"],
    "calendars": ["/123/calendars/synthetic-id/"]
  }
]
```

Leave `calendars` out to allow all of them; otherwise it lists calendar ids, as
`list_calendars` shows them, and `[]` allows none. Make a token with
`openssl rand -hex 32`, keep it in the client's own 1Password item, and hash it
with `printf '%s' "$TOKEN" | shasum -a 256`.
