/** Re-reads one occurrence that list_events returned. */
import {
  type BrokerEvent,
  type ListEventsResult,
  type Query,
  QueryError,
} from "../query/query.js";

export interface GetEventRequest {
  calendarId: string;
  uid: string;
  /** ISO-8601 with offset, or YYYY-MM-DD for an all-day occurrence. */
  start: string;
  recurrenceId?: string | null | undefined;
}

export type GetEventResult = Omit<ListEventsResult, "events"> & {
  event: BrokerEvent | null;
};

const MINUTE = 60_000;
const HALF_DAY = 12 * 60 * MINUTE;

/**
 * A window that holds whatever starts at `start`. For a date it is one day, the
 * smallest maximum that can be configured: an all-day event starts between 14
 * hours before and 12 after UTC midnight of its date, and lasts about a day or
 * more, so it overlaps this whatever the reference zone.
 */
function windowAround(start: string, allDay: boolean) {
  // A date parses as its UTC midnight.
  const at = Date.parse(start);
  // Offsets are output in whole minutes, so a start can be off by seconds.
  const [before, after] = allDay
    ? [HALF_DAY - MINUTE, HALF_DAY + MINUTE]
    : [MINUTE, MINUTE];
  return { start: new Date(at - before), end: new Date(at + after) };
}

/** Date-times are the same at the same instant; dates and null only if equal. */
function sameRecurrenceId(a: string | null, b: string | null): boolean {
  return a?.includes("T") && b?.includes("T")
    ? Date.parse(a) === Date.parse(b)
    : a === b;
}

export async function getEvent(
  query: Pick<Query, "listEvents">,
  { calendarId, uid, start, recurrenceId }: GetEventRequest,
  allowedCalendars: readonly string[] | undefined,
): Promise<GetEventResult> {
  const allDay = !start.includes("T");
  const { events, ...rest } = await query.listEvents(
    { ...windowAround(start, allDay), calendarIds: [calendarId] },
    allowedCalendars,
  );
  const [event, another] = events.filter(
    (e) =>
      e.uid === uid &&
      e.allDay === allDay &&
      (allDay
        ? e.start === start
        : Date.parse(e.start) === Date.parse(start)) &&
      (recurrenceId === undefined ||
        sameRecurrenceId(e.recurrenceId, recurrenceId)),
  );
  if (another) {
    throw new QueryError(
      recurrenceId === undefined
        ? "more than one event matches; pass the recurrenceId of the one you mean"
        : "more than one event matches, even with this recurrenceId; get_event cannot tell them apart, use what list_events returned",
    );
  }
  return { event: event ?? null, ...rest };
}
