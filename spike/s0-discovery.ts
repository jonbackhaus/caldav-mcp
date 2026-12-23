/**
 * S0: does iCloud auth work, and where do discovery and redirects lead?
 *
 *   op run --environment <ID> -- node spike/s0-discovery.ts
 *   op run --environment <ID> -- node spike/s0-discovery.ts --wrong-password
 *
 * Prints redacted results. Raw responses go to spike/out/ (gitignored).
 */
import { fileURLToPath } from "node:url";
import { createAccount } from "tsdav";
import { authHeaders, type Credentials, runStep } from "./lib/run.ts";

const SERVER_URL = "https://caldav.icloud.com/";

export async function discover(creds: Credentials, send: typeof fetch) {
  const { rootUrl, principalUrl, homeUrl } = await createAccount({
    account: { serverUrl: SERVER_URL, accountType: "caldav" },
    headers: authHeaders(creds),
    fetch: send,
  });
  if (!rootUrl || !principalUrl || !homeUrl) {
    throw new Error("Discovery finished without a principal or home URL");
  }
  return {
    rootUrl,
    principalUrl,
    homeUrl,
    partitionHost: new URL(homeUrl).hostname,
  };
}

/** A single request, so a deliberate failure can't look like password guessing. */
export function probeWrongPassword(creds: Credentials, send: typeof fetch) {
  return send(SERVER_URL, {
    method: "PROPFIND",
    headers: {
      ...authHeaders({ ...creds, password: "deliberately-wrong" }),
      depth: "0",
      "content-type": "text/xml;charset=UTF-8",
    },
    body: '<d:propfind xmlns:d="DAV:"><d:prop><d:current-user-principal/></d:prop></d:propfind>',
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--wrong-password")) {
    await runStep("s0-wrong-password", async ({ creds, send, print }) => {
      const res = await probeWrongPassword(creds, send);
      print(`www-authenticate: ${res.headers.get("www-authenticate")}`);
      if (res.status !== 401) {
        throw new Error(`Expected 401 for a wrong password, got ${res.status}`);
      }
    });
  } else {
    await runStep("s0-discovery", async ({ creds, send, print }) => {
      const result = await discover(creds, send);
      for (const [k, v] of Object.entries(result)) print(`${k}: ${v}`);
    });
  }
}
