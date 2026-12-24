/** Expands one iCalendar text into the occurrences in a window (ADR-0001 D7). */
import { createContext, Script } from "node:vm";
import ICAL from "ical.js";

/** The event-derived fields of a BrokerEvent (ADR-0001 D4). */
export interface Occurrence {
  uid: string;
  /** Original start in the series: a UTC instant, or a date for all-day. */
  recurrenceId: string | null;
  allDay: boolean;
  /** All-day: YYYY-MM-DD. Otherwise ISO-8601 in the event's own zone. */
  start: string;
  /** Exclusive. */
  end: string;
  timeZone: string | null;
  title: string;
  status: "confirmed" | "tentative" | "canceled";
  location: string | null;
  description: string | null;
  url: string | null;
  /** Instants for sorting and filtering. All-day: reference zone midnights. */
  startMs: number;
  endMs: number;
}

export interface Window {
  start: Date;
  end: Date;
}

/** Messages are fixed strings: event content never goes into an error. */
export class ExpandError extends Error {
  override name = "ExpandError";
}

const DAY = 86_400_000;
/** Instances walked per series: a daily one reaches this after 270 years. */
const MAX_STEPS = 100_000;
/** ical.js can loop forever inside one call, so the whole expansion is timed. */
const TIMEOUT_MS = 5000;

/*
 * A "wall" time is a local date and time encoded as if it were UTC, in ms.
 * Recurrence is computed on wall times, so local time survives DST changes.
 */

interface Zone {
  /** IANA id, or null when there is none to report. */
  name: string | null;
  /** UTC offset in ms at an instant. */
  offsetAt(instant: number): number;
}

/** The instant of a wall time. Skipped and repeated times follow RFC 5545. */
function instantOf(wall: number, zone: Zone): number {
  const before = zone.offsetAt(wall - DAY);
  for (const offset of [before, zone.offsetAt(wall + DAY)]) {
    if (zone.offsetAt(wall - offset) === offset) return wall - offset;
  }
  return wall - before;
}

const wallOf = (t: ICAL.Time): number =>
  new Date(0).setUTCFullYear(t.year, t.month - 1, t.day) +
  (t.isDate ? 0 : ((t.hour * 60 + t.minute) * 60 + t.second) * 1000);

const timeOf = (wall: number, isDate: boolean): ICAL.Time => {
  const d = new Date(wall);
  return new ICAL.Time(
    {
      year: d.getUTCFullYear(),
      month: d.getUTCMonth() + 1,
      day: d.getUTCDate(),
      hour: d.getUTCHours(),
      minute: d.getUTCMinutes(),
      second: d.getUTCSeconds(),
      isDate,
    },
    ICAL.Timezone.localTimezone,
  );
};

const dateOf = (wall: number): string =>
  new Date(wall).toISOString().slice(0, 10);

const fixedZone = (name: string | null, offset: number): Zone => ({
  name,
  offsetAt: () => offset,
});
const UTC = fixedZone("UTC", 0);

const formats = new Map<string, Intl.DateTimeFormat>();

/** A zone from the IANA database, or undefined if the name is not in it. */
function ianaZone(tzid: string): Zone | undefined {
  // Newer runtimes also accept bare offsets, which are not IANA names.
  if (!/^[A-Za-z]/.test(tzid)) return undefined;
  let format = formats.get(tzid);
  if (!format) {
    try {
      format = new Intl.DateTimeFormat("en-US", {
        timeZone: tzid,
        hourCycle: "h23",
        year: "numeric",
        month: "numeric",
        day: "numeric",
        hour: "numeric",
        minute: "numeric",
        second: "numeric",
      });
    } catch {
      return undefined;
    }
    formats.set(tzid, format);
  }
  const parts = format;
  return {
    name: tzid,
    offsetAt(instant) {
      const p: Record<string, number> = {};
      for (const { type, value } of parts.formatToParts(instant)) {
        p[type] = Number(value);
      }
      const wall = Date.UTC(
        p.year ?? 0,
        (p.month ?? 1) - 1,
        p.day,
        p.hour,
        p.minute,
        p.second,
      );
      return wall - Math.floor(instant / 1000) * 1000;
    },
  };
}

/** Apple's "GMT-0400" style names, which are not IANA zones. */
function appleZone(tzid: string): Zone | undefined {
  const match = /^GMT([+-])(\d\d)(\d\d)$/.exec(tzid);
  if (!match) return undefined;
  const sign = match[1] === "-" ? -1 : 1;
  const hours = Number(match[2]);
  const minutes = Number(match[3]);
  // Etc/GMT names have the sign inverted, and exist from -14 to +12.
  const etc =
    hours === 0 ? "Etc/GMT" : `Etc/GMT${sign < 0 ? "+" : "-"}${hours}`;
  const name = minutes === 0 && ianaZone(etc) ? etc : null;
  return fixedZone(name, sign * (hours * 60 + minutes) * 60_000);
}

interface Change {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  utcOffset: number;
  prevUtcOffset: number;
}

/** A zone defined by the resource's own VTIMEZONE, never registered globally. */
function definedZone(component: ICAL.Component, name: string | null): Zone {
  for (const observance of component.getAllSubcomponents()) {
    for (const rule of observance.getAllProperties("rrule")) {
      // Anything finer would make ical.js build millions of transitions.
      if ((rule.getFirstValue() as ICAL.Recur).freq !== "YEARLY") {
        throw new ExpandError("unsupported VTIMEZONE rule");
      }
    }
  }
  const zone = new ICAL.Timezone({ component, tzid: "resource" });
  const changes = (): Change[] => zone.changes as Change[];
  const at = (c: Change) =>
    Date.UTC(c.year, c.month - 1, c.day, c.hour, c.minute, c.second);
  return {
    name,
    offsetAt(instant) {
      // Makes ical.js compute the transitions up to this year. They are in UTC.
      zone.utcOffset(timeOf(instant, false));
      const all = changes();
      const last = all.findLast((c) => at(c) <= instant);
      return (last?.utcOffset ?? all[0]?.prevUtcOffset ?? 0) * 1000;
    },
  };
}

type Zones = (tzid: string | undefined) => Zone;

function zonesOf(calendar: ICAL.Component, reference: Zone): Zones {
  const defined = new Map<string, ICAL.Component>();
  for (const c of calendar.getAllSubcomponents("vtimezone")) {
    const usable =
      c.getFirstSubcomponent("standard") || c.getFirstSubcomponent("daylight");
    if (usable) defined.set(String(c.getFirstPropertyValue("tzid")), c);
  }
  const cache = new Map<string, Zone>();
  return (tzid) => {
    // No TZID means a floating time.
    if (!tzid) return reference;
    let zone = cache.get(tzid);
    if (!zone) {
      const component = defined.get(tzid);
      const named = appleZone(tzid) ?? ianaZone(tzid);
      zone = component ? definedZone(component, named?.name ?? null) : named;
      if (!zone) throw new ExpandError("unknown time zone");
      cache.set(tzid, zone);
    }
    return zone;
  };
}

/** A date or date-time with the zone it was written in. */
interface Moment {
  wall: number;
  zone: Zone;
  isDate: boolean;
  floating: boolean;
}

function moment(
  value: ICAL.Time,
  tzid: string | undefined,
  zones: Zones,
): Moment {
  const utc = value.zone === ICAL.Timezone.utcTimezone;
  return {
    wall: wallOf(value),
    zone: value.isDate ? zones(undefined) : utc ? UTC : zones(tzid),
    isDate: value.isDate,
    floating: value.isDate || (!utc && !tzid),
  };
}

const instant = (m: Moment) => instantOf(m.wall, m.zone);

const tzidOf = (property: ICAL.Property): string | undefined =>
  property.getFirstParameter("tzid") || undefined;

/** Every value of every property of one name. */
function moments(c: ICAL.Component, name: string, zones: Zones): Moment[] {
  return c
    .getAllProperties(name)
    .flatMap((p) =>
      p.getValues().map((v) => moment(v as ICAL.Time, tzidOf(p), zones)),
    );
}

/** One VEVENT: its own start and end, and what it says about the event. */
interface Vevent {
  component: ICAL.Component;
  start: Moment;
  end: Moment;
}

function vevent(component: ICAL.Component, zones: Zones): Vevent {
  const [start] = moments(component, "dtstart", zones);
  if (!start) throw new ExpandError("event without a start");
  let [end] = moments(component, "dtend", zones);
  if (!end) {
    const duration = component.getFirstPropertyValue(
      "duration",
    ) as ICAL.Duration | null;
    let wall = start.wall;
    if (duration) {
      // Days and weeks are nominal (local), hours and less are exact.
      const sign = duration.isNegative ? -1 : 1;
      wall += sign * (duration.weeks * 7 + duration.days) * DAY;
      const exact =
        sign *
        ((duration.hours * 60 + duration.minutes) * 60 + duration.seconds) *
        1000;
      if (exact) {
        const to = instantOf(wall, start.zone) + exact;
        wall = to + start.zone.offsetAt(to);
      }
    }
    end = { ...start, wall };
  }
  // An all-day event covers at least its first day.
  if (start.isDate && end.wall <= start.wall) {
    end = { ...start, wall: start.wall + DAY };
  }
  return { component, start, end };
}

/** Days for all-day events, elapsed time otherwise. */
const lengthOf = ({ start, end }: Vevent): number =>
  start.isDate ? end.wall - start.wall : instant(end) - instant(start);

/** ISO-8601 with the zone's offset at that instant. */
function format(at: number, zone: Zone): string {
  const minutes = Math.round(zone.offsetAt(at) / 60_000);
  const abs = Math.abs(minutes);
  const two = (n: number) => String(n).padStart(2, "0");
  const local = new Date(at + minutes * 60_000).toISOString().slice(0, 19);
  const sign = minutes < 0 ? "-" : "+";
  return `${local}${sign}${two(Math.floor(abs / 60))}:${two(abs % 60)}`;
}

/** Where an occurrence falls: a start and an end, ready to output. */
type Times = Pick<
  Occurrence,
  "allDay" | "start" | "end" | "startMs" | "endMs" | "timeZone"
>;

function times(start: Moment, end: Moment): Times {
  if (start.isDate) {
    return {
      allDay: true,
      start: dateOf(start.wall),
      end: dateOf(end.wall),
      startMs: instant(start),
      endMs: instant(end),
      timeZone: null,
    };
  }
  const startMs = instant(start);
  const endMs = instant(end);
  return {
    allDay: false,
    start: format(startMs, start.zone),
    end: format(endMs, end.zone),
    startMs,
    endMs,
    timeZone: start.floating ? null : start.zone.name,
  };
}

/** A start of the given length, ending in the zone `like` ends in. */
function lasting(start: Moment, length: number, like: Vevent): Times {
  if (start.isDate) {
    return times(start, { ...start, wall: start.wall + length });
  }
  const to = instant(start) + length;
  const zone = like.end.zone;
  return times(start, { ...start, zone, wall: to + zone.offsetAt(to) });
}

function occurrence(
  component: ICAL.Component,
  uid: string,
  recurrenceId: string | null,
  when: Times,
): Occurrence {
  const text = (name: string): string | null => {
    const value = component.getFirstPropertyValue(name);
    return value === null ? null : String(value);
  };
  const status = text("status")?.toUpperCase();
  return {
    uid,
    recurrenceId,
    ...when,
    title: text("summary") ?? "",
    status:
      status === "CANCELLED"
        ? "canceled"
        : status === "TENTATIVE"
          ? "tentative"
          : "confirmed",
    location: text("location"),
    description: text("description"),
    url: text("url"),
  };
}

/** Identifies an instance of a series, however its time was written. */
function keyOf(m: Moment, series: Moment): string {
  if (series.isDate) return dateOf(m.wall);
  return m.isDate ? dateOf(m.wall) : new Date(instant(m)).toISOString();
}

interface Override extends Vevent {
  id: Moment;
  future: boolean;
}

/** A RANGE=THISANDFUTURE override, as a change to later instances. */
interface Change0 {
  from: number;
  shift: number;
  length: number;
  event: Override;
}

/** An instance the series generates, as a wall time in the series' zone. */
interface Instance {
  wall: number;
  /** Set by an RDATE period, which has its own length. */
  length?: number;
}

function* instances(
  master: Vevent,
  zones: Zones,
  last: number,
): Generator<Instance> {
  const { component, start } = master;
  const inSeriesZone = (m: Moment) => {
    if (start.isDate || m.isDate) return m.wall;
    const at = instant(m);
    return at + start.zone.offsetAt(at);
  };

  yield { wall: start.wall };

  for (const property of component.getAllProperties("rdate")) {
    for (const value of property.getValues()) {
      if (value instanceof ICAL.Period) {
        const from = moment(value.start, tzidOf(property), zones);
        const to = value.end
          ? instant(moment(value.end, tzidOf(property), zones))
          : instant(from) + value.duration.toSeconds() * 1000;
        yield { wall: inSeriesZone(from), length: to - instant(from) };
      } else {
        const m = moment(value as ICAL.Time, tzidOf(property), zones);
        yield { wall: inSeriesZone(m) };
      }
    }
  }

  let steps = 0;
  for (const property of component.getAllProperties("rrule")) {
    const rule = (property.getFirstValue() as ICAL.Recur).clone();
    if (rule.until) {
      // UNTIL is usually UTC. Compare it as a wall time in the series' zone.
      let until = inSeriesZone(moment(rule.until, undefined, zones));
      if (rule.until.isDate && !start.isDate) until += DAY - 1000;
      rule.until = timeOf(until, start.isDate);
    }
    const iterator = rule.iterator(timeOf(start.wall, start.isDate));
    for (let t = iterator.next(); t; t = iterator.next()) {
      if (++steps > MAX_STEPS) throw new ExpandError("too many occurrences");
      const wall = wallOf(t);
      // Rule instances come in order.
      if (wall > last) break;
      yield { wall };
    }
  }
}

function expandSeries(
  uid: string,
  master: Vevent,
  overrides: Map<string, Override>,
  zones: Zones,
  window: { start: number; end: number },
): Occurrence[] {
  const { start } = master;
  const length = lengthOf(master);

  const changes: Change0[] = [...overrides.values()]
    .filter((o) => o.future)
    .map((event) => {
      const at = instant(event.id);
      const from = start.isDate ? event.id.wall : at + start.zone.offsetAt(at);
      return {
        from,
        shift: event.start.wall - from,
        length: lengthOf(event),
        event,
      };
    })
    .sort((a, b) => a.from - b.from);

  // Wall times outside these bounds cannot reach the window, whatever the
  // offset (under two days) or the change that applies to them.
  const shifts = changes.map((c) => c.shift);
  const first =
    window.start -
    2 * DAY -
    Math.max(length, ...changes.map((c) => c.length)) -
    Math.max(0, ...shifts);
  const last = window.end + 2 * DAY - Math.min(0, ...shifts);

  const excluded = new Set(
    moments(master.component, "exdate", zones).map((m) => keyOf(m, start)),
  );
  const seen = new Set<string>();
  const found: Occurrence[] = [];
  for (const instance of instances(master, zones, last)) {
    const own = { ...start, wall: instance.wall };
    // An RDATE period may be longer than the series' events.
    if (own.wall > last || (own.wall < first && !instance.length)) continue;
    const key = keyOf(own, start);
    const day = dateOf(own.wall);
    if (seen.has(key) || excluded.has(key) || excluded.has(day)) continue;
    seen.add(key);
    // An override of this very instance is added by the caller.
    if (overrides.has(key) || overrides.has(day)) continue;

    const change = changes.findLast((c) => c.from <= own.wall);
    if (change) {
      const { event, shift } = change;
      const moved = { ...event.start, wall: own.wall + shift };
      found.push(
        occurrence(
          event.component,
          uid,
          key,
          lasting(moved, change.length, event),
        ),
      );
    } else {
      const when = lasting(own, instance.length ?? length, master);
      found.push(occurrence(master.component, uid, key, when));
    }
  }
  return found;
}

/** All VEVENTs of one UID. */
interface Series {
  masters: ICAL.Component[];
  overrides: ICAL.Component[];
}

function expand(
  ics: string,
  window: { start: number; end: number },
  referenceZone: string,
): Occurrence[] {
  const calendar = new ICAL.Component(ICAL.parse(ics));
  if (calendar.name !== "vcalendar") throw new ExpandError("not a calendar");
  const reference = ianaZone(referenceZone);
  if (!reference) throw new ExpandError("unknown reference zone");
  const zones = zonesOf(calendar, reference);

  const byUid = new Map<string, Series>();
  for (const component of calendar.getAllSubcomponents("vevent")) {
    const uid = component.getFirstPropertyValue("uid");
    if (!uid) throw new ExpandError("event without a UID");
    let series = byUid.get(String(uid));
    if (!series) {
      series = { masters: [], overrides: [] };
      byUid.set(String(uid), series);
    }
    const override = component.hasProperty("recurrence-id");
    series[override ? "overrides" : "masters"].push(component);
  }

  const found: Occurrence[] = [];
  for (const [uid, series] of byUid) {
    const masters = series.masters.map((c) => vevent(c, zones));
    const recurring = masters.filter(
      (m) =>
        m.component.hasProperty("rrule") || m.component.hasProperty("rdate"),
    );
    const overrides = new Map<string, Override>();
    for (const component of series.overrides) {
      const property = component.getFirstProperty("recurrence-id");
      const [id] = moments(component, "recurrence-id", zones);
      if (!property || !id) throw new ExpandError("unusable RECURRENCE-ID");
      overrides.set(keyOf(id, recurring[0]?.start ?? id), {
        ...vevent(component, zones),
        id,
        future: property.getFirstParameter("range") === "THISANDFUTURE",
      });
    }

    for (const master of masters) {
      if (recurring.includes(master)) {
        found.push(...expandSeries(uid, master, overrides, zones, window));
      } else if (!overrides.has(keyOf(master.start, master.start))) {
        const when = times(master.start, master.end);
        found.push(occurrence(master.component, uid, null, when));
      }
    }
    // Placed by their own time, so one moved into or out of the window is
    // handled, and one without a master is still an occurrence.
    for (const [key, o] of overrides) {
      found.push(occurrence(o.component, uid, key, times(o.start, o.end)));
    }
  }

  return found.filter(
    (o) =>
      o.startMs < window.end &&
      // An event without duration counts on the window's first moment.
      (o.endMs > window.start || o.startMs === window.start),
  );
}

const sandbox = createContext({});
const call = new Script("run()");

/**
 * The occurrences in one iCalendar text that overlap [start, end), unordered.
 * All-day and floating events are placed in `referenceZone` (ADR-0001 D6).
 * Throws ExpandError for input it cannot expand completely.
 */
export function expandIcs(
  ics: string,
  { start, end }: Window,
  referenceZone: string,
): Occurrence[] {
  const window = { start: start.getTime(), end: end.getTime() };
  sandbox.run = () => expand(ics, window, referenceZone);
  try {
    return call.runInContext(sandbox, { timeout: TIMEOUT_MS }) as Occurrence[];
  } catch (error) {
    if (error instanceof ExpandError) throw error;
    // Parser messages quote the input, so the original error is dropped.
    throw new ExpandError("unusable iCalendar data");
  } finally {
    sandbox.run = undefined;
  }
}
