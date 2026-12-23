/**
 * S4: which change-tracking mechanisms does iCloud honor?
 *
 *   op run --environment <ID> -- node spike/s4-sync.ts "<calendar name>" baseline
 *   (change something in the calendar)
 *   op run --environment <ID> -- node spike/s4-sync.ts "<calendar name>" changes
 *
 * "baseline" also tries an invalid token. "changes" compares ctag,
 * sync-collection and an ETag diff with the saved state, then updates it, so it
 * can be repeated. Prints counts only; state stays in spike/out/.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { propfind, syncCollection } from "tsdav";
import { authHeaders, type Credentials, runStep } from "./lib/run.ts";
import { discover } from "./s0-discovery.ts";
import { listCollections } from "./s1-collections.ts";
import { isMember } from "./s3-subscription.ts";

type Etags = Record<string, string>;

interface Saved {
  ctag: string | undefined;
  token: string;
  etags: Etags;
}

const text = (v: unknown): string | undefined => {
  const t =
    v && typeof v === "object"
      ? ((v as { _cdata?: unknown })._cdata ?? (v as { _text?: unknown })._text)
      : v;
  return typeof t === "string" || typeof t === "number" ? String(t) : undefined;
};

export async function readState(
  url: string,
  creds: Credentials,
  send: typeof fetch,
) {
  const [res] = await propfind({
    url,
    props: { "cs:getctag": {}, "d:sync-token": {} },
    depth: "0",
    headers: authHeaders(creds),
    fetch: send,
  });
  if (!res?.ok) throw new Error(`Reading state failed: ${res?.status}`);
  return { ctag: text(res.props?.getctag), token: text(res.props?.syncToken) };
}

export async function listEtags(
  url: string,
  creds: Credentials,
  send: typeof fetch,
): Promise<Etags> {
  const responses = await propfind({
    url,
    props: { "d:getetag": {} },
    depth: "1",
    headers: authHeaders(creds),
    fetch: send,
  });
  const failed = responses.find((r) => !r.ok);
  if (failed) throw new Error(`Listing etags failed: ${failed.status}`);
  return Object.fromEntries(
    responses
      .filter((r) => isMember(r.href, url))
      .map((r) => [r.href ?? "", text(r.props?.getetag) ?? ""]),
  );
}

/** One sync-collection REPORT. An empty token asks for everything. */
export async function syncReport(
  url: string,
  token: string,
  creds: Credentials,
  send: typeof fetch,
) {
  // tsdav drops the HTTP status and the new token, so read them here.
  let status = 0;
  let body = "";
  const responses = await syncCollection({
    url,
    props: { "d:getetag": {} },
    syncLevel: 1,
    syncToken: token,
    headers: authHeaders(creds),
    fetch: async (input, init) => {
      const res = await send(input, init);
      status = res.status;
      body = await res.clone().text();
      return res;
    },
  });
  const rejected = status !== 207;
  const members = rejected
    ? []
    : responses.filter((r) => isMember(r.href, url));
  return {
    status,
    token: rejected
      ? undefined
      : text(responses[0]?.raw?.multistatus?.syncToken),
    changed: Object.fromEntries(
      members
        .filter((r) => r.ok)
        .map((r) => [r.href ?? "", text(r.props?.getetag) ?? ""]),
    ) as Etags,
    deleted: members.filter((r) => r.status === 404).map((r) => r.href ?? ""),
    error: rejected ? body : undefined,
  };
}

export function diffEtags(before: Etags, after: Etags) {
  return {
    added: Object.keys(after).filter((h) => !(h in before)),
    changed: Object.keys(after).filter(
      (h) => h in before && before[h] !== after[h],
    ),
    deleted: Object.keys(before).filter((h) => !(h in after)),
  };
}

const count = (r: Awaited<ReturnType<typeof syncReport>>) =>
  `status ${r.status}, ${Object.keys(r.changed).length} changed, ${r.deleted.length} deleted`;

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [, , name, mode] = process.argv;
  const stateFile = fileURLToPath(
    new URL("./out/s4-state.json", import.meta.url),
  );
  const save = (s: Saved) =>
    writeFileSync(stateFile, JSON.stringify(s), { mode: 0o600 });

  await runStep(`s4-sync-${mode}`, async ({ creds, send, print }) => {
    if (!name || (mode !== "baseline" && mode !== "changes")) {
      throw new Error("Usage: s4-sync.ts <calendar name> baseline|changes");
    }
    const { homeUrl } = await discover(creds, send);
    const matches = (await listCollections(homeUrl, creds, send)).filter(
      (c) => c.name === name,
    );
    const [calendar] = matches;
    if (!calendar || matches.length > 1) {
      throw new Error(`${matches.length} calendars have that name; need 1`);
    }
    const { url } = calendar;
    const now = await readState(url, creds, send);
    const etags = await listEtags(url, creds, send);
    print(`members: ${Object.keys(etags).length}`);

    if (mode === "baseline") {
      const full = await syncReport(url, "", creds, send);
      print(`empty token: ${count(full)}`);
      print(
        `  same resources as the listing: ${JSON.stringify(diffEtags(etags, full.changed)) === '{"added":[],"changed":[],"deleted":[]}'}`,
      );
      print(`  same token as PROPFIND: ${full.token === now.token}`);
      if (!full.token) throw new Error("No sync-token returned");

      const again = await syncReport(url, full.token, creds, send);
      print(`returned token: ${count(again)}`);
      print(`  token unchanged: ${again.token === full.token}`);

      const bad = await syncReport(url, "not-a-real-token", creds, send);
      print(`invalid token: ${count(bad)}, body: ${bad.error}`);

      save({ ctag: now.ctag, token: full.token, etags });
      return;
    }

    const saved = JSON.parse(readFileSync(stateFile, "utf8")) as Saved;
    print(`ctag changed: ${saved.ctag !== now.ctag}`);
    const sync = await syncReport(url, saved.token, creds, send);
    print(`sync-collection: ${count(sync)}`);
    const diff = diffEtags(saved.etags, etags);
    print(
      `ETag diff: ${diff.added.length} added, ${diff.changed.length} changed, ${diff.deleted.length} deleted`,
    );
    const viaSync = [...Object.keys(sync.changed), ...sync.deleted].sort();
    const viaDiff = [...diff.added, ...diff.changed, ...diff.deleted].sort();
    print(
      `both name the same resources: ${JSON.stringify(viaSync) === JSON.stringify(viaDiff)}`,
    );
    if (sync.token) save({ ctag: now.ctag, token: sync.token, etags });
  });
}
