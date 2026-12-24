/**
 * Checks on the raw text, for what ical.js would silently drop or rewrite: a
 * component it cannot name, and a date it reads as a different one.
 */
import { ExpandError } from "./error.js";
import { dayOf } from "./rule.js";

const DATE = /^(\d{4})(\d\d)(\d\d)(?:T(\d\d)(\d\d)(\d\d)Z?)?$/;
const DATED = new Set([
  "DTSTART",
  "DTEND",
  "RECURRENCE-ID",
  "EXDATE",
  "RDATE",
  "RRULE",
]);
/** The value of a content line, past parameters that may be quoted. */
const VALUE = /^[^;:]*(?:;(?:[^;:"]|"[^"]*")*)*:(.*)$/;

const unusable = () => new ExpandError("unusable iCalendar data");

export const nameOf = (line: string): string =>
  /^[^;:]*/.exec(line)?.[0].trim().toUpperCase() ?? "";

function checkDate(value: string): void {
  const match = DATE.exec(value);
  if (!match) throw unusable();
  const [year, month, day, hour, minute, second] = match
    .slice(1)
    .map((field) => Number(field ?? 0)) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  // Day 0 of the next month is the last day of this one.
  const days = new Date(dayOf(year, month, 0)).getUTCDate();
  if (month < 1 || month > 12 || day < 1 || day > days) throw unusable();
  // A second of 60 is a leap second.
  if (hour > 23 || minute > 59 || second > 60) throw unusable();
}

function checkDates(name: string, line: string): void {
  const value = VALUE.exec(line)?.[1]?.trimEnd();
  if (value === undefined) throw unusable();
  if (name === "RRULE") {
    for (const [, until] of value.matchAll(/(?:^|;)UNTIL=([^;]*)/gi)) {
      checkDate(until as string);
    }
    return;
  }
  for (const item of value.split(",")) {
    if (name !== "RDATE") checkDate(item);
    else {
      // A period ends in a date-time or a duration.
      const [from, to, ...rest] = item.split("/");
      if (rest.length) throw unusable();
      checkDate(from as string);
      if (to !== undefined && !/^[+-]?P/.test(to)) checkDate(to);
    }
  }
}

/** The unfolded lines of a VEVENT or VTIMEZONE, ready to check and parse. */
export type Block = string[];

export interface Parts {
  /** The calendar without its events and time zones. */
  rest: string[];
  timeZones: Block[];
  events: { uid: string | undefined; lines: Block }[];
}

/**
 * The text unfolded and cut into its components, with BEGIN and END lines
 * written one way. Throws if the structure can't be read.
 */
export function split(ics: string): Parts {
  const parts: Parts = { rest: [], timeZones: [], events: [] };
  const open: string[] = [];
  let block = parts.rest;
  let calendars = 0;
  for (const line of ics.replace(/\r?\n[ \t]/g, "").split(/\r?\n/)) {
    if (!line) continue;
    const name = nameOf(line);
    if (name !== "BEGIN" && name !== "END") {
      if (!open.length) throw unusable();
      // Not the UID of an alarm inside the event.
      if (name === "UID" && open.length === 2 && open[1] === "VEVENT") {
        const event = parts.events.at(-1);
        if (event) event.uid ??= VALUE.exec(line)?.[1];
      }
      block.push(line);
      continue;
    }
    const component = /^(?:BEGIN|END):\s*([A-Z0-9-]+)\s*$/i
      .exec(line)?.[1]
      ?.toUpperCase();
    if (!component) throw unusable();
    if (name === "BEGIN") {
      // Anywhere else an event would be overlooked.
      if (component === "VEVENT" && open.at(-1) !== "VCALENDAR") {
        throw unusable();
      }
      // One calendar, around everything else.
      if ((component === "VCALENDAR") !== (open.length === 0)) throw unusable();
      if (component === "VCALENDAR" && ++calendars > 1) throw unusable();
      if (open.length === 1 && component === "VEVENT") {
        block = [];
        parts.events.push({ uid: undefined, lines: block });
      } else if (open.length === 1 && component === "VTIMEZONE") {
        block = [];
        parts.timeZones.push(block);
      }
      open.push(component);
      block.push(`${name}:${component}`);
    } else {
      if (open.pop() !== component) throw unusable();
      block.push(`${name}:${component}`);
      if (open.length === 1) block = parts.rest;
    }
  }
  if (open.length || !calendars) throw unusable();
  return parts;
}

/** A block as text to parse, once its dates are known to exist. */
export function checked(lines: Block): string {
  for (const line of lines) {
    const name = nameOf(line);
    if (DATED.has(name)) checkDates(name, line);
  }
  return lines.join("\r\n");
}
