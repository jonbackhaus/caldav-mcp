/** A UID content line; a quoted parameter value may hold a colon. */
const UID = /^UID(?:;(?:"[^"]*"|[^":])*)?:(.+)$/i;

/** The UID of the first VEVENT that has one, without parsing the whole text. */
export function eventUid(ics: string): string | undefined {
  const open: string[] = [];
  for (const line of ics.replace(/\r?\n[ \t]/g, "").split(/\r?\n/)) {
    const [, edge, component] = /^(BEGIN|END):(.+)$/i.exec(line) ?? [];
    if (edge && component) {
      if (edge.toUpperCase() === "BEGIN") open.push(component.toUpperCase());
      else open.pop();
    } else if (open.at(-1) === "VEVENT") {
      const uid = UID.exec(line)?.[1];
      if (uid) return uid;
    }
  }
  return undefined;
}
