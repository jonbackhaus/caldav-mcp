/**
 * S5: does our recurrence expansion agree with iCloud's and with Calendar.app?
 *
 *   op run --environment <ID> -- node spike/s5-recurrence.ts [<from> <to>]
 *
 * Reads the series to list from spike/out/s5-series.json, as
 * [{ "label", "calendar", "title" }], because titles are private. Prints
 * labels, dates and counts only. Every event in those calendars is compared
 * with iCloud's <C:expand>, not just the listed series.
 * Over long windows iCloud returns only about 50 occurrences per series, so
 * "only ours" is expected there.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ICAL from "ical.js";
import { expandIcs, listInstances, type Occurrence } from "./lib/expand.ts";
import { runStep } from "./lib/run.ts";
import { discover } from "./s0-discovery.ts";
import { listCollections } from "./s1-collections.ts";
import { queryEvents } from "./s3-subscription.ts";

type ByUid = Map<string, Occurrence[]>;
type Difference = Occurrence & { uid: string };

export function compare(ours: ByUid, theirs: ByUid) {
  const flatten = (m: ByUid): Map<string, Difference> =>
    new Map(
      [...m].flatMap(([uid, list]) =>
        list.map((o) => [`${uid} ${o.start} ${o.end}`, { ...o, uid }] as const),
      ),
    );
  const a = flatten(ours);
  const b = flatten(theirs);
  const both = [...a].filter(([k]) => b.has(k));
  return {
    matched: both.length,
    onlyOurs: [...a].filter(([k]) => !b.has(k)).map(([, o]) => o),
    onlyTheirs: [...b].filter(([k]) => !a.has(k)).map(([, o]) => o),
    statusDiffers: both
      .filter(([k, o]) => b.get(k)?.status !== o.status)
      .map(([, o]) => o),
  };
}

const vevents = (ics: string) =>
  new ICAL.Component(ICAL.parse(ics)).getAllSubcomponents("vevent");
const prop = (c: ICAL.Component | undefined, name: string) =>
  String(c?.getFirstPropertyValue(name) ?? "");

function group(
  resources: { data: string | undefined }[],
  toList: (ics: string) => Occurrence[],
): ByUid {
  const map: ByUid = new Map();
  for (const { data } of resources) {
    if (!data) continue;
    const uid = prop(vevents(data)[0], "uid");
    map.set(uid, [...(map.get(uid) ?? []), ...toList(data)]);
  }
  return map;
}

const local = (o: Occurrence) =>
  o.allDay
    ? `${o.start} all day`
    : new Date(o.start).toLocaleString("en-US", {
        timeZone: "America/New_York",
        weekday: "short",
        year: "numeric",
        month: "short",
        day: "2-digit",
        hour: "numeric",
        minute: "2-digit",
      });
const describeOccurrence = (o: Occurrence) =>
  `${local(o)}${o.status === "CONFIRMED" ? "" : ` [${o.status}]`}${o.moved ? ` (moved from ${o.recurrenceId})` : ""}`;

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [, , from = "2026-10-20T04:00Z", to = "2027-03-20T04:00Z"] =
    process.argv;
  const range = { start: new Date(from), end: new Date(to) };

  await runStep("s5-recurrence", async ({ creds, send, print }) => {
    const wanted = JSON.parse(
      readFileSync(new URL("./out/s5-series.json", import.meta.url), "utf8"),
    ) as { label: string; calendar: string; title: string }[];
    const { homeUrl } = await discover(creds, send);
    const collections = await listCollections(homeUrl, creds, send);
    print(`window: ${from} to ${to}`);

    for (const name of new Set(wanted.map((w) => w.calendar))) {
      const calendar = collections.find((c) => c.name === name);
      const series = wanted.filter((w) => w.calendar === name);
      const labels = series.map((w) => w.label).join(", ");
      if (!calendar) throw new Error(`Calendar for ${labels} not found`);

      const raw = await queryEvents(calendar.url, creds, send);
      const expanded = await queryEvents(
        calendar.url,
        creds,
        send,
        range,
        true,
      );
      const ours = group(raw, (ics) => expandIcs(ics, range));
      const theirs = group(expanded, listInstances);

      const c = compare(ours, theirs);
      const all = [...ours.values()].flat();
      print(`\n== calendar of ${labels}`);
      print(
        `our expansion vs iCloud: ${c.matched} match, ${c.onlyOurs.length} only ours, ${c.onlyTheirs.length} only iCloud, ${c.statusDiffers.length} status differs`,
      );
      print(
        `in window: ${all.filter((o) => o.moved).length} moved, ${all.filter((o) => o.status === "CANCELLED").length} canceled, ${all.filter((o) => o.allDay).length} all-day`,
      );
      const show = (what: string, list: Occurrence[]) => {
        for (const o of list.slice(0, 10)) {
          print(`  ${what}: ${describeOccurrence(o)}`);
        }
      };
      show("only ours", c.onlyOurs);
      show("only iCloud", c.onlyTheirs);
      show("status differs", c.statusDiffers);

      for (const { label, title } of series) {
        const found = raw.filter(
          ({ data }) =>
            data && vevents(data).some((e) => prop(e, "summary") === title),
        );
        print(`\n-- ${label}: ${found.length} resources with this title`);
        for (const { data = "" } of found) {
          const occurrences = expandIcs(data, range);
          if (occurrences.length === 0) continue;
          const all = vevents(data);
          const master = all.find((e) => !e.hasProperty("recurrence-id"));
          print(
            `  RRULE ${prop(master, "rrule") || "none"}; zone ${master?.getFirstProperty("dtstart")?.getParameter("tzid") ?? "none"}; ${master?.getAllProperties("exdate").length ?? 0} EXDATE; ${all.length - (master ? 1 : 0)} overrides`,
          );
          for (const o of occurrences) print(`    ${describeOccurrence(o)}`);
        }
      }
    }
  });
}
