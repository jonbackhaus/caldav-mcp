/**
 * The tools' input and output shapes. Inputs are strict: a misspelled filter
 * that was dropped would silently answer a different question.
 */
import { z } from "zod";
import type {
  BrokerEvent,
  CalendarSummary,
  MissingCalendar,
  Warning,
} from "../query/query.js";

const DATE_TIME =
  "must be an ISO-8601 date-time with Z or an offset, with seconds, e.g. 2026-11-19T18:00:00-05:00";

// Zod's ISO formats also refuse impossible dates, which Date rolls over.
const dateTime = z.iso.datetime({ offset: true, error: DATE_TIME });

const names = (key: string, what: string) =>
  z
    .array(z.string())
    .min(1, `${key} must not be empty; omit it to query every calendar`)
    .optional()
    .describe(what);

export const listCalendarsInput = z.strictObject({});

export const listEventsInput = z.strictObject({
  start: dateTime.describe(`Start of the window (inclusive). It ${DATE_TIME}`),
  end: dateTime.describe(`End of the window (exclusive). It ${DATE_TIME}`),
  calendarIds: names(
    "calendarIds",
    "Only these calendar ids, as list_calendars returns them.",
  ),
  calendarNames: names(
    "calendarNames",
    "Only calendars with these exact names. Combined with calendarIds.",
  ),
  includeCanceled: z
    .boolean()
    .optional()
    .describe("Include canceled occurrences. Default true."),
});

export const getEventInput = z.strictObject({
  calendarId: z.string().describe("The event's calendarId."),
  uid: z.string().describe("The event's uid."),
  start: z
    .union([dateTime, z.iso.date()], {
      error: `start ${DATE_TIME}, or YYYY-MM-DD for an all-day event`,
    })
    .describe(
      "The occurrence's start exactly as list_events returned it: a date-time with offset, or YYYY-MM-DD for an all-day event.",
    ),
  recurrenceId: z
    .union([dateTime, z.iso.date()], {
      error: `recurrenceId ${DATE_TIME}, or YYYY-MM-DD for an all-day series, or null`,
    })
    .nullable()
    .optional()
    .describe(
      "The occurrence's recurrenceId. Needed only if several share a start.",
    ),
});

const calendarSummary = z.strictObject({
  id: z.string(),
  name: z.string(),
  kind: z.enum(["calendar", "subscription"]),
  color: z.string().nullable(),
  lastSyncedAt: z.string().nullable(),
  stale: z.boolean(),
}) satisfies z.ZodType<CalendarSummary>;

const brokerEvent = z.strictObject({
  calendarId: z.string(),
  calendarName: z.string(),
  uid: z.string(),
  recurrenceId: z.string().nullable(),
  allDay: z.boolean(),
  start: z.string(),
  end: z.string(),
  timeZone: z.string().nullable(),
  title: z.string(),
  status: z.enum(["confirmed", "tentative", "canceled"]),
  location: z.string().nullable(),
  description: z.string().nullable(),
  url: z.string().nullable(),
  href: z.string(),
  etag: z.string(),
}) satisfies z.ZodType<BrokerEvent>;

const missingCalendar = z.strictObject({
  type: z.literal("missing_calendar"),
  calendarId: z.string(),
}) satisfies z.ZodType<MissingCalendar>;

const about = { calendarId: z.string(), calendarName: z.string() };
const warning = z.union([
  z.strictObject({
    ...about,
    type: z.literal("unreadable_events"),
    count: z.number(),
  }),
  z.strictObject({ ...about, type: z.literal("not_synced") }),
  missingCalendar,
]) satisfies z.ZodType<Warning>;

const freshness = { asOf: z.string().nullable(), stale: z.boolean() };

export const listCalendarsOutput = z.strictObject({
  calendars: z.array(calendarSummary),
  ...freshness,
  warnings: z.array(missingCalendar),
});

export const listEventsOutput = z.strictObject({
  events: z.array(brokerEvent),
  ...freshness,
  warnings: z.array(warning),
});

export const getEventOutput = z.strictObject({
  event: brokerEvent.nullable(),
  ...freshness,
  warnings: z.array(warning),
});
