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

/** The text unfolded, with BEGIN and END lines written one way. */
export function prepare(ics: string): string {
  const open: string[] = [];
  const lines = ics.replace(/\r?\n[ \t]/g, "").split(/\r?\n/);
  return lines
    .map((line) => {
      const name = /^[^;:]*/.exec(line)?.[0].trim().toUpperCase() ?? "";
      if (DATED.has(name)) checkDates(name, line);
      if (name !== "BEGIN" && name !== "END") return line;
      const component = /^(?:BEGIN|END):\s*([A-Z0-9-]+)\s*$/i
        .exec(line)?.[1]
        ?.toUpperCase();
      if (!component) throw unusable();
      if (name === "BEGIN") {
        // Anywhere else an event would be overlooked.
        if (component === "VEVENT" && open.at(-1) !== "VCALENDAR") {
          throw unusable();
        }
        open.push(component);
      } else if (open.pop() !== component) {
        throw unusable();
      }
      return `${name}:${component}`;
    })
    .join("\r\n");
}
