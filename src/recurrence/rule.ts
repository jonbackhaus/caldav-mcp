/**
 * RRULE iteration (RFC 5545 3.3.10) on wall times: local date and time encoded
 * as if UTC, in ms. ical.js only parses the rule. Its iterator returns wrong or
 * missing instances for many valid rules, without an error.
 */
import type ICAL from "ical.js";
import { ExpandError } from "./error.js";

export const DAY = 86_400_000;

/**
 * Counts work against a budget, and throws past it. `ahead` is work known to
 * follow: refused now if it can't fit, and counted when done.
 */
export type Spend = (steps: number, ahead?: number) => void;

/** UTC midnight. Months and days past the end roll into the next one. */
export const dayOf = (year: number, month: number, day: number): number =>
  new Date(0).setUTCFullYear(year, month, day);

const WEEKDAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
const PARTS = new Set([
  "",
  "freq",
  "until",
  "count",
  "interval",
  "wkst",
  "bysecond",
  "byminute",
  "byhour",
  "byday",
  "bymonthday",
  "byyearday",
  "byweekno",
  "bymonth",
  "bysetpos",
]);
/** Index of the finest time field a frequency steps through. */
const LEVEL: Record<string, number> = {
  HOURLY: 0,
  MINUTELY: 1,
  SECONDLY: 2,
};
const UNIT: Record<string, number> = {
  SECONDLY: 1000,
  MINUTELY: 60_000,
  HOURLY: 3_600_000,
  DAILY: DAY,
};

const unsupported = () => new ExpandError("unsupported recurrence rule");

interface ByDay {
  /** 0 for every such weekday. */
  nth: number;
  weekday: number;
}

/**
 * The instances a rule adds after DTSTART, in order, up to `stop`. DTSTART
 * itself is the first instance of COUNT, whether or not it matches the rule.
 * UNTIL is the caller's to apply, through `stop`. Returns true when COUNT ended
 * the rule, so there is nothing past the last instance yielded.
 */
export function* ruleTimes(
  property: ICAL.Property,
  dtstart: number,
  isDate: boolean,
  stop: number,
  spend: Spend,
): Generator<number, boolean> {
  const rule = property.getFirstValue() as ICAL.Recur;
  // A part this code does not know, such as RSCALE, would change the result.
  const written = property.toJSON()[3] as object;
  if (Object.keys(written).some((name) => !PARTS.has(name))) {
    throw unsupported();
  }
  const { freq, interval, count } = rule;
  const parts = rule.parts as Record<string, unknown[] | undefined>;
  const numbers = (name: string) => parts[name] as number[] | undefined;
  const level = LEVEL[freq] ?? -1;

  const byWeekNo = numbers("BYWEEKNO");
  const byYearDay = numbers("BYYEARDAY");
  const bySetPos = numbers("BYSETPOS");
  let byMonth = numbers("BYMONTH");
  let byMonthDay = numbers("BYMONTHDAY");
  let byDay = (parts.BYDAY as string[] | undefined)?.map(
    (value): ByDay => ({
      nth: Number(value.slice(0, -2)),
      weekday: WEEKDAYS.indexOf(value.slice(-2)),
    }),
  );

  // Combinations RFC 5545 forbids, or gives no meaning to.
  const ordinal = byDay?.some((d) => d.nth !== 0);
  if (
    [byMonthDay, byYearDay, byWeekNo, bySetPos].some((v) => v?.includes(0)) ||
    (byWeekNo && freq !== "YEARLY") ||
    (byYearDay && ["DAILY", "WEEKLY", "MONTHLY"].includes(freq)) ||
    (byMonthDay && freq === "WEEKLY") ||
    (ordinal && (byWeekNo || (freq !== "MONTHLY" && freq !== "YEARLY"))) ||
    numbers("BYSECOND")?.includes(60) ||
    (isDate && level >= 0)
  ) {
    throw unsupported();
  }

  // What the rule leaves open comes from DTSTART.
  const first = new Date(dtstart);
  const firstDay = Math.floor(dtstart / DAY) * DAY;
  if (freq === "YEARLY" && !byYearDay && !byMonthDay && !byDay) {
    if (byWeekNo) {
      byDay = [{ nth: 0, weekday: first.getUTCDay() }];
    } else {
      byMonthDay = [first.getUTCDate()];
      byMonth ??= [first.getUTCMonth() + 1];
    }
  }
  if (freq === "MONTHLY" && !byMonthDay && !byDay) {
    byMonthDay = [first.getUTCDate()];
  }
  if (freq === "WEEKLY" && !byDay) {
    byDay = [{ nth: 0, weekday: first.getUTCDay() }];
  }

  // Hour, minute and second: the values each period expands to, or for the
  // fields the frequency steps through, the values it is limited to.
  const limits = ["BYHOUR", "BYMINUTE", "BYSECOND"].map((name) =>
    isDate ? undefined : numbers(name),
  );
  const own = [
    first.getUTCHours(),
    first.getUTCMinutes(),
    first.getUTCSeconds(),
  ];
  /** Times of day in ms, sorted, for a period starting at `from`. At most 86,400. */
  const timesIn = (from: number): number[] => {
    const at = new Date(from);
    const period = [
      at.getUTCHours(),
      at.getUTCMinutes(),
      at.getUTCSeconds(),
    ] as const;
    let times = [0];
    for (const [i, scale] of [3_600_000, 60_000, 1000].entries()) {
      const limit = limits[i];
      const stepped = period[i] as number;
      const values =
        i > level
          ? (limit ?? [own[i] as number])
          : !limit || limit.includes(stepped)
            ? [stepped]
            : [];
      const sorted = [...values].sort((a, b) => a - b);
      times = times.flatMap((t) => sorted.map((v) => t + v * scale));
    }
    return times;
  };
  // The same for every period, unless the frequency is finer than a day.
  const daily = level < 0 ? timesIn(firstDay) : undefined;

  const wkst = rule.wkst - 1;
  const weekStart = (day: number) =>
    day - ((new Date(day).getUTCDay() - wkst + 7) % 7) * DAY;
  /** Week 1 is the first with at least four days in the year. */
  const weekOne = (year: number) => weekStart(dayOf(year, 0, 4));

  /** Whether `n`, or `n` counted from the end of `length`, is listed. */
  const listed = (list: number[], n: number, length: number) =>
    list.includes(n) || list.includes(n - length - 1);

  const weekdays = byDay && new Set(byDay.map((d) => d.weekday));

  const matches = (day: number): boolean => {
    // First, as it rules out most days cheaply. 1970-01-01 was a Thursday.
    if (weekdays && !weekdays.has((((day / DAY + 4) % 7) + 7) % 7)) {
      return false;
    }
    const date = new Date(day);
    const year = date.getUTCFullYear();
    const month = date.getUTCMonth();
    if (byMonth && !byMonth.includes(month + 1)) return false;
    if (byWeekNo) {
      const week = weekStart(day);
      const weekYear = new Date(week + 3 * DAY).getUTCFullYear();
      const one = weekOne(weekYear);
      const total = (weekOne(weekYear + 1) - one) / (7 * DAY);
      if (!listed(byWeekNo, (week - one) / (7 * DAY) + 1, total)) return false;
    }
    if (byYearDay) {
      const jan1 = dayOf(year, 0, 1);
      const length = (dayOf(year + 1, 0, 1) - jan1) / DAY;
      if (!listed(byYearDay, (day - jan1) / DAY + 1, length)) return false;
    }
    if (byMonthDay) {
      const length = (dayOf(year, month + 1, 1) - dayOf(year, month, 1)) / DAY;
      if (!listed(byMonthDay, date.getUTCDate(), length)) return false;
    }
    if (!byDay) return true;
    return byDay.some(({ nth, weekday }) => {
      if (weekday !== date.getUTCDay()) return false;
      if (nth === 0) return true;
      // The nth such weekday of the month, or of the year.
      const inMonth = freq === "MONTHLY" || byMonth !== undefined;
      const from = inMonth ? dayOf(year, month, 1) : dayOf(year, 0, 1);
      const to = inMonth ? dayOf(year, month + 1, 0) : dayOf(year, 11, 31);
      return nth > 0
        ? nth === Math.floor((day - from) / (7 * DAY)) + 1
        : -nth === Math.floor((to - day) / (7 * DAY)) + 1;
    });
  };

  const unit = UNIT[freq];
  const periodStart = (k: number): number => {
    const step = k * interval;
    if (freq === "YEARLY") return dayOf(first.getUTCFullYear() + step, 0, 1);
    if (freq === "MONTHLY") {
      return dayOf(first.getUTCFullYear(), first.getUTCMonth() + step, 1);
    }
    if (freq === "WEEKLY") return weekStart(firstDay) + step * 7 * DAY;
    const size = unit as number;
    return Math.floor(dtstart / size) * size + step * size;
  };

  const range = (from: number, to: number): number[] =>
    Array.from({ length: (to - from) / DAY }, (_, i) => from + i * DAY);
  const daysIn = (from: number): number[] => {
    const year = new Date(from).getUTCFullYear();
    const month = new Date(from).getUTCMonth();
    if (freq === "YEARLY") {
      const months = byMonth
        ? [...byMonth].sort((a, b) => a - b).map((m) => m - 1)
        : [...Array(12).keys()];
      return months.flatMap((m) =>
        range(dayOf(year, m, 1), dayOf(year, m + 1, 1)),
      );
    }
    if (freq === "MONTHLY") return range(from, dayOf(year, month + 1, 1));
    if (freq === "WEEKLY") return range(from, from + 7 * DAY);
    return [Math.floor(from / DAY) * DAY];
  };

  // Every period costs at least a step, and so does every instance COUNT asks
  // for. A walk that can't fit its budget is refused before it starts.
  const end = new Date(stop);
  const years = end.getUTCFullYear() - first.getUTCFullYear();
  const lastPeriod =
    freq === "YEARLY"
      ? Math.floor(years / interval)
      : freq === "MONTHLY"
        ? Math.floor(
            (years * 12 + end.getUTCMonth() - first.getUTCMonth()) / interval,
          )
        : Math.floor(
            (stop - periodStart(0)) / (periodStart(1) - periodStart(0)),
          );
  spend(0, count ? Math.min(lastPeriod + 1, count - 1) : lastPeriod + 1);

  let total = 1;
  for (let k = 0; ; k++) {
    const from = periodStart(k);
    // Also ends the loop when the date is out of range, which gives NaN.
    if (!(from <= stop)) return false;
    const days = daysIn(from).filter(matches);
    const times = days.length ? (daily ?? timesIn(from)) : [];
    const size = days.length * times.length;
    spend(Math.max(1, size));

    const at = (i: number) =>
      (days[Math.floor(i / times.length)] as number) +
      (times[i % times.length] as number);
    // BYSETPOS picks from the whole period, before DTSTART is applied.
    const chosen = bySetPos
      ? [...new Set(bySetPos.map((p) => (p > 0 ? p - 1 : size + p)))]
          .filter((i) => i >= 0 && i < size)
          .sort((a, b) => a - b)
      : undefined;
    for (let i = 0; i < (chosen?.length ?? size); i++) {
      const wall = at(chosen ? (chosen[i] as number) : i);
      if (wall <= dtstart) continue;
      if (wall > stop) return false;
      if (count && ++total > count) return true;
      yield wall;
      if (count && total === count) return true;
    }
  }
}
