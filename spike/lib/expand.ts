/** Recurrence expansion with ical.js, to compare against iCloud and Calendar.app. */
import ICAL from "ical.js";

export interface Occurrence {
  /** All-day: YYYY-MM-DD. Otherwise a UTC instant. */
  start: string;
  end: string;
  allDay: boolean;
  /** Original start of an occurrence in a series. */
  recurrenceId: string | null;
  status: string;
  /** An override that starts at a different time than the series says. */
  moved: boolean;
}

export interface Range {
  start: Date;
  end: Date;
}

/** Where all-day and floating events are placed (ADR-0001 D6). */
const REFERENCE_ZONE = "America/New_York";

/** The instant of a wall-clock time ("2026-11-07T15:14:00") in a named zone. */
function fromLocal(wall: string, zone: string): Date {
  const timeZone = zone.replace(/^GMT([+-]\d\d)(\d\d)$/, "$1:$2");
  const format = new Intl.DateTimeFormat("sv-SE", {
    timeZone,
    dateStyle: "short",
    timeStyle: "medium",
  });
  const target = Date.parse(`${wall}Z`);
  let utc = target;
  // The second pass corrects a first guess on the other side of a DST change.
  for (let i = 0; i < 2; i++) {
    const shown = Date.parse(`${format.format(utc).replace(" ", "T")}Z`);
    utc += target - shown;
  }
  return new Date(utc);
}

/** ical.js leaves a time floating when its TZID has no VTIMEZONE in the data. */
function iso(t: ICAL.Time, tzid?: string): string {
  if (t.isDate) return t.toString();
  if (t.zone !== ICAL.Timezone.localTimezone) return t.toJSDate().toISOString();
  return fromLocal(t.toString(), tzid ?? REFERENCE_ZONE).toISOString();
}

const tzidOf = (e: ICAL.Event, name: string): string | undefined =>
  e.component.getFirstProperty(name)?.getFirstParameter("tzid");

const events = (ics: string): ICAL.Event[] =>
  new ICAL.Component(ICAL.parse(ics))
    .getAllSubcomponents("vevent")
    .map((c) => new ICAL.Event(c));

function toOccurrence(
  event: ICAL.Event,
  start: ICAL.Time,
  end: ICAL.Time,
  recurrenceId: ICAL.Time | null,
): Occurrence {
  const status = event.component.getFirstPropertyValue("status");
  const startZone = tzidOf(event, "dtstart");
  const from = iso(start, startZone);
  const original =
    recurrenceId &&
    iso(recurrenceId, tzidOf(event, "recurrence-id") ?? startZone);
  return {
    start: from,
    end: iso(end, tzidOf(event, "dtend") ?? startZone),
    allDay: start.isDate,
    recurrenceId: original,
    status: status ? String(status) : "CONFIRMED",
    moved: original !== null && original !== from,
  };
}

const override = (e: ICAL.Event) =>
  toOccurrence(e, e.startDate, e.endDate, e.recurrenceId);

const instant = (o: Occurrence, time: string): Date =>
  o.allDay ? fromLocal(`${time}T00:00:00`, REFERENCE_ZONE) : new Date(time);

const overlaps = (o: Occurrence, { start, end }: Range) =>
  instant(o, o.end) > start && instant(o, o.start) < end;

/** Every VEVENT as written, for responses the server has already expanded. */
export function listInstances(ics: string): Occurrence[] {
  return events(ics).map((e) =>
    toOccurrence(e, e.startDate, e.endDate, e.recurrenceId ?? null),
  );
}

/** Occurrences of one resource (a series and its overrides) that overlap a range. */
export function expandIcs(ics: string, range: Range): Occurrence[] {
  const all = events(ics);
  // Overrides are placed by their own time, so one moved into or out of the
  // range is handled even if its original slot is on the other side.
  const overrides = all.filter((e) => e.recurrenceId).map(override);
  const overridden = new Set(overrides.map((o) => o.recurrenceId));

  const regular = all
    .filter((e) => !e.recurrenceId)
    .flatMap((e) => {
      if (!e.isRecurring()) {
        return [toOccurrence(e, e.startDate, e.endDate, null)];
      }
      const found: Occurrence[] = [];
      const iterator = e.iterator();
      for (let t = iterator.next(); t; t = iterator.next()) {
        const o = toOccurrence(e, t, e.getOccurrenceDetails(t).endDate, t);
        if (instant(o, o.start) >= range.end) break;
        if (!overridden.has(o.recurrenceId)) found.push(o);
      }
      return found;
    });

  return [...regular, ...overrides]
    .filter((o) => overlaps(o, range))
    .sort((a, b) => a.start.localeCompare(b.start));
}
