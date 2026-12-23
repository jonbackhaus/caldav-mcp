/**
 * S0: does iCloud auth work, and where do discovery and redirects lead?
 *
 *   op run --environment <ID> -- node spike/s0-discovery.ts
 *   op run --environment <ID> -- node spike/s0-discovery.ts --wrong-password
 *
 * Prints redacted results. Raw responses go to spike/out/ (gitignored).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createAccount, getBasicAuthHeaders } from "tsdav";
import { createGuardedFetch, type Exchange } from "./lib/guarded-fetch.ts";

const SERVER_URL = "https://caldav.icloud.com/";

export interface Credentials {
  username: string;
  password: string;
}

export function readCredentials(
  env: Record<string, string | undefined>,
): Credentials {
  const username = env.ICLOUD_APPLE_ID?.trim();
  const password = env.ICLOUD_APP_PASSWORD?.trim();
  if (!username || !password) {
    const missing = [
      !username && "ICLOUD_APPLE_ID",
      !password && "ICLOUD_APP_PASSWORD",
    ].filter(Boolean);
    throw new Error(`Missing or empty: ${missing.join(", ")}`);
  }
  return { username, password };
}

const authHeaders = (creds: Credentials): Record<string, string> => {
  const { authorization } = getBasicAuthHeaders(creds);
  if (!authorization) throw new Error("tsdav returned no authorization header");
  return { authorization };
};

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

/** Hides credentials and numeric account IDs; keeps the pNN partition host. */
export function redact(text: string, creds: Credentials): string {
  return text
    .replaceAll(creds.username, "<redacted>")
    .replaceAll(creds.password, "<redacted>")
    .replace(/\d{5,}/g, "<id>");
}

async function main(): Promise<void> {
  const creds = readCredentials(process.env);
  const wrongPassword = process.argv.includes("--wrong-password");
  const print = (line: string) => console.log(redact(line, creds));

  const exchanges: Exchange[] = [];
  const send = createGuardedFetch({
    onExchange: (e) => {
      exchanges.push(e);
      const location = e.headers.location ? ` -> ${e.headers.location}` : "";
      print(`${e.method} ${e.url} ${e.status} ${e.ms}ms${location}`);
    },
  });

  try {
    if (wrongPassword) {
      const res = await probeWrongPassword(creds, send);
      print(`www-authenticate: ${res.headers.get("www-authenticate")}`);
      if (res.status !== 401) {
        throw new Error(`Expected 401 for a wrong password, got ${res.status}`);
      }
    } else {
      const result = await discover(creds, send);
      for (const [k, v] of Object.entries(result)) print(`${k}: ${v}`);
    }
  } catch (e) {
    // Rethrow only a redacted message: tsdav's errors include account URLs.
    const cause = e instanceof Error && e.cause ? ` (${e.cause})` : "";
    print(`FAILED: ${e instanceof Error ? e.message : e}${cause}`);
    process.exitCode = 1;
  } finally {
    const dir = fileURLToPath(new URL("./out/", import.meta.url));
    mkdirSync(dir, { recursive: true });
    const name = wrongPassword ? "s0-wrong-password.json" : "s0-discovery.json";
    writeFileSync(dir + name, JSON.stringify(exchanges, null, 2), {
      mode: 0o600,
    });
    console.log(`Raw responses: spike/out/${name}`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((e: unknown) => {
    console.error(e instanceof Error ? e.message : "S0 failed");
    process.exitCode = 1;
  });
}
