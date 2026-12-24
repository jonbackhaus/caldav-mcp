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
| `HEALTHCHECK_PING_URL` | no | |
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
