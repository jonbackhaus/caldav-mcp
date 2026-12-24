/**
 * The MCP adapter over the query core (ADR-0001 D1, D2). One server is built
 * per request, holding only the tools that the client's scopes allow.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { type Client, hasScope } from "../auth.js";
import { errorName, type Log, type LogEntry } from "../log.js";
import { type Query, QueryError } from "../query/query.js";
import { VERSION } from "../version.js";
import { getEvent } from "./get-event.js";
import {
  getEventInput,
  getEventOutput,
  listCalendarsInput,
  listCalendarsOutput,
  listEventsInput,
  listEventsOutput,
} from "./schemas.js";

export interface McpDependencies {
  query: Query;
  sync: { check(): Promise<void> };
  mode: "auto" | "manual";
  log: Log;
}

const FRESHNESS =
  "stale=true means the data may be out of date or incomplete (asOf says as of when), so do not treat a missing event as free time.";
const MISSING =
  "A missing_calendar warning names a calendar you are allowed to read that the broker cannot find, so its events are missing: tell the user. It was deleted, recreated or mistyped, or, if no calendar is listed at all, not synced yet.";
const WARNINGS = `warnings name calendars with unreadable events or that were never synced: their events may be missing. ${MISSING}`;

export function createMcpServer(
  client: Client,
  { query, sync, mode, log }: McpDependencies,
): McpServer {
  const server = new McpServer(
    { name: "caldav-mcp", version: VERSION },
    // Declared, so that a client with no tools gets an empty list, not an error.
    { capabilities: { tools: {} } },
  );
  const allowed = client.calendars;

  /**
   * Runs one call. Only a QueryError's message is safe to send: the SDK would
   * otherwise return the message of whatever was thrown.
   */
  async function run<T extends object>(
    tool: string,
    work: () => T | Promise<T>,
    counts: (result: T) => LogEntry,
  ) {
    const began = performance.now();
    const done = (outcome: string, more: LogEntry) =>
      log({
        msg: "tool call",
        client: client.id,
        tool,
        outcome,
        durationMs: Math.round(performance.now() - began),
        ...more,
      });
    try {
      // In manual mode nothing else brings the cache up to date (D8).
      if (mode === "manual") await sync.check();
      const result = await work();
      done("ok", counts(result));
      return {
        content: [{ type: "text" as const, text: JSON.stringify(result) }],
        structuredContent: { ...result } as Record<string, unknown>,
      };
    } catch (e) {
      const expected = e instanceof QueryError;
      done(expected ? "rejected" : "error", { error: errorName(e) });
      const text = expected ? e.message : "internal error";
      return { isError: true, content: [{ type: "text" as const, text }] };
    }
  }

  const annotations = { readOnlyHint: true };

  // A tool exists only for a client that holds its scope (D3).
  if (hasScope(client, "calendar:read")) {
    server.registerTool(
      "list_calendars",
      {
        description: `List the calendars you can read, with their ids, names and how current each is. ${FRESHNESS} ${MISSING}`,
        inputSchema: listCalendarsInput,
        outputSchema: listCalendarsOutput,
        annotations,
      },
      () =>
        run(
          "list_calendars",
          () => query.listCalendars(allowed),
          (r) => ({ count: r.calendars.length, warnings: r.warnings.length }),
        ),
    );

    server.registerTool(
      "list_events",
      {
        description: `List the events that overlap [start, end), each occurrence of a recurring event separately, sorted by start. All-day events have YYYY-MM-DD dates; every end is exclusive. ${FRESHNESS} ${WARNINGS}`,
        inputSchema: listEventsInput,
        outputSchema: listEventsOutput,
        annotations,
      },
      ({ start, end, ...filters }) =>
        run(
          "list_events",
          () =>
            query.listEvents(
              { ...filters, start: new Date(start), end: new Date(end) },
              allowed,
            ),
          (r) => ({ count: r.events.length, warnings: r.warnings.length }),
        ),
    );

    server.registerTool(
      "get_event",
      {
        description: `Re-read one occurrence that list_events returned, by calendarId, uid and start. event is null if it is no longer there (moved or deleted) or cannot be read: check stale and warnings before concluding it is gone. ${FRESHNESS} ${MISSING}`,
        inputSchema: getEventInput,
        outputSchema: getEventOutput,
        annotations,
      },
      (request) =>
        run(
          "get_event",
          () => getEvent(query, request, allowed),
          (r) => ({ count: r.event ? 1 : 0, warnings: r.warnings.length }),
        ),
    );
  }

  return server;
}
