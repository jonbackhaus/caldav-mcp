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
