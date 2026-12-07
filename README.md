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

Secrets come from 1Password. Fill in the vault/item names in `op.env` (it holds
only `op://` references) and run under `op run`:

```bash
docker build -t caldav-mcp .
op run --env-file=op.env -- sh -c 'docker run --rm -p 8080:8080 \
  -e ICLOUD_APPLE_ID -e ICLOUD_APP_PASSWORD -e HEALTHCHECK_PING_URL \
  -e CLIENT_REGISTRY_PATH=/etc/caldav-mcp/clients.json \
  -v "$PWD/clients.json:/etc/caldav-mcp/clients.json:ro" \
  -v caldav-data:/data caldav-mcp'
```

Never commit real vault names or secrets.
