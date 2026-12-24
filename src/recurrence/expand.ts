/** Expands one iCalendar text into the occurrences in a window (ADR-0001 D7). */
import { createContext, Script } from "node:vm";
import ICAL from "ical.js";
import { ExpandError } from "./error.js";
import { prepare } from "./prepare.js";
import { DAY, dayOf, ruleTimes, type Spend } from "./rule.js";

export { ExpandError };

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

/**
 * Instances and periods walked, for the whole text. A daily series reaches this
 * after 680 years, and the results it allows fit in a 512 MB heap.
 */
const MAX_STEPS = 250_000;
/** Some hostile text is slow to parse or match, so the expansion is timed. */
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
  dayOf(t.year, t.month - 1, t.day) +
  (t.isDate ? 0 : ((t.hour * 60 + t.minute) * 60 + t.second) * 1000);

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
  // Intl ignores letter case. So must the key, or the cache has no bound.
  const key = tzid.toLowerCase();
  let format = formats.get(key);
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
    formats.set(key, format);
  }
  return {
    name: tzid,
    offsetAt(instant) {
      const p: Record<string, number> = {};
      for (const { type, value } of format.formatToParts(instant)) {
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
  /** The instant the offsets change. */
  at: number;
  from: number;
  to: number;
}

/** Every change of a VTIMEZONE up to the wall time `stop`, in order. */
function changesUpTo(
  observances: ICAL.Component[],
  stop: number,
  spend: Spend,
): Change[] {
  const changes: Change[] = [];
  for (const observance of observances) {
    const offset = (name: string) =>
      (observance.getFirstPropertyValue(name) as ICAL.UtcOffset).toSeconds() *
      1000;
    const from = offset("tzoffsetfrom");
    const to = offset("tzoffsetto");
    // Onsets are local times in the offset before them, unless written in UTC.
    const add = (wall: number, utc = false) => {
      spend(1);
      changes.push({ at: utc ? wall : wall - from, from, to });
    };
    const dtstart = observance.getFirstPropertyValue("dtstart") as ICAL.Time;
    const start = wallOf(dtstart);
    add(start);
    for (const property of observance.getAllProperties("rdate")) {
      for (const value of property.getValues()) {
        if (!(value instanceof ICAL.Time)) {
          throw new ExpandError("unsupported VTIMEZONE rule");
        }
        // A date takes its time of day from DTSTART.
        const time = value.isDate ? start - Math.floor(start / DAY) * DAY : 0;
        add(wallOf(value) + time, value.zone === ICAL.Timezone.utcTimezone);
      }
    }
    for (const property of observance.getAllProperties("rrule")) {
      const { freq, until } = property.getFirstValue() as ICAL.Recur;
      // Anything finer would make millions of transitions.
      if (freq !== "YEARLY") {
        throw new ExpandError("unsupported VTIMEZONE rule");
      }
      let last = stop;
      if (until) {
        const utc = until.zone === ICAL.Timezone.utcTimezone;
        last = Math.min(stop, wallOf(until) + (utc ? from : 0));
      }
      for (const wall of ruleTimes(property, start, false, last, spend)) {
        add(wall);
      }
    }
  }
  return changes.sort((a, b) => a.at - b.at);
}

const observancesOf = (component: ICAL.Component): ICAL.Component[] => [
  ...component.getAllSubcomponents("standard"),
  ...component.getAllSubcomponents("daylight"),
];

/** Whether a VTIMEZONE says enough to give an offset at any instant. */
function isUsable(component: ICAL.Component): boolean {
  const observances = observancesOf(component);
  return (
    observances.length > 0 &&
    observances.every((o) =>
      ["dtstart", "tzoffsetfrom", "tzoffsetto"].every((n) => o.hasProperty(n)),
    )
  );
}

/** A zone defined by the resource's own VTIMEZONE, never registered globally. */
function definedZone(
  component: ICAL.Component,
  name: string | null,
  spend: Spend,
): Zone {
  const observances = observancesOf(component);
  let changes: Change[] = [];
  let covered = Number.NEGATIVE_INFINITY;
  return {
    name,
    offsetAt(instant) {
      if (!(instant <= covered)) {
        covered = instant + 10 * 366 * DAY;
        changes = changesUpTo(observances, covered + 2 * DAY, spend);
      }
      const last = changes.findLast((c) => c.at <= instant);
      return last?.to ?? changes[0]?.from ?? 0;
    },
  };
}

type Zones = (tzid: string | undefined) => Zone;

function zonesOf(
  calendar: ICAL.Component,
  reference: Zone,
  spend: Spend,
): Zones {
  const defined = new Map<string, ICAL.Component>();
  for (const c of calendar.getAllSubcomponents("vtimezone")) {
    if (isUsable(c)) {
      defined.set(String(c.getFirstPropertyValue("tzid")), c);
    }
  }
  const cache = new Map<string, Zone>();
  return (tzid) => {
    // No TZID means a floating time.
    if (!tzid) return reference;
    let zone = cache.get(tzid);
    if (!zone) {
      const component = defined.get(tzid);
      const named = appleZone(tzid) ?? ianaZone(tzid);
      zone = component
        ? definedZone(component, named?.name ?? null, spend)
        : named;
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
  /** Set where the wall time does not say which pass of a repeated hour. */
  at?: number;
}

/**
 * `series` is the zone of the series the value belongs to: a local time written
 * without TZID or Z there is in that zone, not the reference zone.
 */
function moment(
  value: ICAL.Time,
  tzid: string | undefined,
  zones: Zones,
  series?: Zone,
): Moment {
  const utc = value.zone === ICAL.Timezone.utcTimezone;
  return {
    wall: wallOf(value),
    zone: value.isDate
      ? zones(undefined)
      : utc
        ? UTC
        : tzid || !series
          ? zones(tzid)
          : series,
    isDate: value.isDate,
    floating: value.isDate || (!utc && !tzid && !series),
  };
}

const instant = (m: Moment) => m.at ?? instantOf(m.wall, m.zone);

const tzidOf = (property: ICAL.Property): string | undefined =>
  property.getFirstParameter("tzid") || undefined;

/** Every value of every property of one name. */
function moments(
  c: ICAL.Component,
  name: string,
  zones: Zones,
  series?: Zone,
): Moment[] {
  return c
    .getAllProperties(name)
    .flatMap((p) =>
      p
        .getValues()
        .map((v) => moment(v as ICAL.Time, tzidOf(p), zones, series)),
    );
}

/**
 * How long an event lasts, in ms. Days of a DURATION and of an all-day event
 * are nominal: they keep the local time across DST. The rest is elapsed time.
 */
interface Length {
  nominal: number;
  exact: number;
}

function durationOf(duration: ICAL.Duration): Length {
  const sign = duration.isNegative ? -1 : 1;
  const { weeks, days, hours, minutes, seconds } = duration;
  return {
    nominal: sign * (weeks * 7 + days) * DAY,
    exact: sign * ((hours * 60 + minutes) * 60 + seconds) * 1000,
  };
}

/** The length between a start and an end that are both written out. */
const between = (start: Moment, end: Moment): Length =>
  start.isDate
    ? { nominal: end.wall - start.wall, exact: 0 }
    : { nominal: 0, exact: instant(end) - instant(start) };

/**
 * The end of an event of this length, in `zone` if timed. It is never before
 * the start, and an all-day event covers at least its first day.
 */
function endAfter(start: Moment, length: Length, zone: Zone): Moment {
  const wall = start.wall + length.nominal;
  if (start.isDate) {
    const end = wall + length.exact;
    return { ...start, wall: end > start.wall ? end : start.wall + DAY };
  }
  const at = Math.max(
    instant(start),
    instantOf(wall, start.zone) + length.exact,
  );
  return { ...start, zone, at, wall: at + zone.offsetAt(at) };
}

/** One VEVENT: its own start and end, and what it says about the event. */
interface Vevent {
  component: ICAL.Component;
  start: Moment;
  length: Length;
  end: Moment;
}

function vevent(component: ICAL.Component, zones: Zones): Vevent {
  const [start] = moments(component, "dtstart", zones);
  if (!start) throw new ExpandError("event without a start");
  const [dtend] = moments(component, "dtend", zones, start.zone);
  const duration = component.getFirstPropertyValue(
    "duration",
  ) as ICAL.Duration | null;
  const length = dtend
    ? between(start, dtend)
    : duration
      ? durationOf(duration)
      : { nominal: 0, exact: 0 };
  const end = endAfter(start, length, dtend?.zone ?? start.zone);
  return { component, start, length, end };
}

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
const lasting = (start: Moment, length: Length, like: Vevent): Times =>
  times(start, endAfter(start, length, like.end.zone));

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
  return series.isDate || m.isDate
    ? dateOf(m.wall)
    : new Date(instant(m)).toISOString();
}

interface Override extends Vevent {
  id: Moment;
  future: boolean;
}

/** An instance the series generates, as a wall time in the series' zone. */
interface Instance {
  wall: number;
  /** Set by an RDATE period, which has its own length. */
  length?: Length;
}

function* instances(
  master: Vevent,
  zones: Zones,
  last: number,
  spend: Spend,
): Generator<Instance> {
  const { component, start } = master;
  const inSeriesZone = (m: Moment) => {
    if (start.isDate || m.isDate) return m.wall;
    const at = instant(m);
    return at + start.zone.offsetAt(at);
  };

  yield { wall: start.wall };

  for (const property of component.getAllProperties("rdate")) {
    const read = (value: ICAL.Time) =>
      moment(value, tzidOf(property), zones, start.zone);
    for (const value of property.getValues()) {
      spend(1);
      if (value instanceof ICAL.Period) {
        const from = read(value.start);
        const length = value.end
          ? between(from, read(value.end))
          : durationOf(value.duration);
        yield { wall: inSeriesZone(from), length };
      } else {
        yield { wall: inSeriesZone(read(value as ICAL.Time)) };
      }
    }
  }

  for (const property of component.getAllProperties("rrule")) {
    const { until } = property.getFirstValue() as ICAL.Recur;
    let stop = last;
    if (until) {
      // UNTIL is usually UTC. Compare it as a wall time in the series' zone.
      let end = inSeriesZone(moment(until, undefined, zones, start.zone));
      if (until.isDate && !start.isDate) end += DAY - 1000;
      stop = Math.min(stop, end);
    }
    const walls = ruleTimes(property, start.wall, start.isDate, stop, spend);
    for (const wall of walls) yield { wall };
  }
}

function expandSeries(
  uid: string,
  master: Vevent,
  overrides: Map<string, Override>,
  zones: Zones,
  window: { start: number; end: number },
  spend: Spend,
): Occurrence[] {
  const { start, length } = master;

  // RANGE=THISANDFUTURE overrides, as changes to later instances.
  const changes = [...overrides.values()]
    .filter((o) => o.future)
    .map((event) => {
      const at = instant(event.id);
      const from = start.isDate ? event.id.wall : at + start.zone.offsetAt(at);
      return {
        from,
        shift: event.start.wall - from,
        length: event.length,
        event,
      };
    })
    .sort((a, b) => a.from - b.from);

  // Wall times outside these bounds cannot reach the window, whatever the
  // offset (under two days) or the change that applies to them.
  const shifts = changes.map((c) => c.shift);
  const sizes = [length, ...changes.map((c) => c.length)].map(
    (l) => l.nominal + l.exact,
  );
  const first =
    window.start - 2 * DAY - Math.max(0, ...sizes) - Math.max(0, ...shifts);
  const last = window.end + 2 * DAY - Math.min(0, ...shifts);

  const excluded = new Set(
    moments(master.component, "exdate", zones, start.zone).map((m) =>
      keyOf(m, start),
    ),
  );
  const seen = new Set<string>();
  const found: Occurrence[] = [];
  for (const instance of instances(master, zones, last, spend)) {
    const own = { ...start, wall: instance.wall };
    // An RDATE period may be longer than the series' events.
    if (own.wall > last || (own.wall < first && !instance.length)) continue;
    const key = keyOf(own, start);
    if (seen.has(key) || excluded.has(key) || excluded.has(dateOf(own.wall))) {
      continue;
    }
    seen.add(key);
    // An override of this very instance is added by the caller.
    if (overrides.has(key)) continue;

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

/** Whether a series can have more than one instance on a day. */
const repeatsWithinDay = (component: ICAL.Component): boolean =>
  component.getAllProperties("rrule").some((property) => {
    const { freq, parts } = property.getFirstValue() as ICAL.Recur;
    const many = parts as Record<string, unknown[] | undefined>;
    return (
      ["HOURLY", "MINUTELY", "SECONDLY"].includes(freq) ||
      ["BYHOUR", "BYMINUTE", "BYSECOND"].some(
        (name) => (many[name]?.length ?? 0) > 1,
      )
    );
  });

/** Which of two versions of one override is older, by SEQUENCE then DTSTAMP. */
function isOlder(a: ICAL.Component, b: ICAL.Component): boolean {
  const sequence = (c: ICAL.Component) =>
    Number(c.getFirstPropertyValue("sequence") ?? 0);
  const stamp = (c: ICAL.Component) => {
    const value = c.getFirstPropertyValue("dtstamp");
    return value instanceof ICAL.Time ? wallOf(value) : 0;
  };
  return (sequence(a) - sequence(b) || stamp(a) - stamp(b)) < 0;
}

function expand(
  ics: string,
  window: { start: number; end: number },
  referenceZone: string,
): Occurrence[] {
  const calendar = new ICAL.Component(ICAL.parse(prepare(ics)));
  if (calendar.name !== "vcalendar") throw new ExpandError("not a calendar");
  const reference = ianaZone(referenceZone);
  if (!reference) throw new ExpandError("unknown reference zone");
  let steps = 0;
  const spend: Spend = (n) => {
    steps += n;
    if (steps > MAX_STEPS) throw new ExpandError("too many occurrences");
  };
  const zones = zonesOf(calendar, reference, spend);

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
      const event = vevent(component, zones);
      const main = recurring[0];
      const property = component.getFirstProperty("recurrence-id");
      let [id] = moments(
        component,
        "recurrence-id",
        zones,
        (main ?? event).start.zone,
      );
      if (!property || !id) throw new ExpandError("unusable RECURRENCE-ID");
      // A date on a timed series means the instance of that day.
      if (id.isDate && main && !main.start.isDate) {
        if (repeatsWithinDay(main.component)) {
          throw new ExpandError("unusable RECURRENCE-ID");
        }
        const { wall } = main.start;
        const timeOfDay = wall - Math.floor(wall / DAY) * DAY;
        id = { ...main.start, wall: id.wall + timeOfDay };
      }
      const key = keyOf(id, main?.start ?? id);
      const previous = overrides.get(key);
      if (previous && isOlder(component, previous.component)) continue;
      overrides.set(key, {
        ...event,
        id,
        future: property.getFirstParameter("range") === "THISANDFUTURE",
      });
    }

    for (const master of masters) {
      if (recurring.includes(master)) {
        // Not push(...): a long series would overflow the stack.
        const list = expandSeries(uid, master, overrides, zones, window, spend);
        for (const o of list) found.push(o);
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
