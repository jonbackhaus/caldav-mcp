/** Shared harness for spike steps: credentials, redaction, guarded fetch, raw output. */
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { getBasicAuthHeaders } from "tsdav";
import { createGuardedFetch, type Exchange } from "./guarded-fetch.ts";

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

export const authHeaders = (creds: Credentials): Record<string, string> => {
  const { authorization } = getBasicAuthHeaders(creds);
  if (!authorization) throw new Error("tsdav returned no authorization header");
  return { authorization };
};

/** Hides credentials and numeric account IDs; keeps the pNN partition host. */
export function redact(text: string, creds: Credentials): string {
  return text
    .replaceAll(creds.username, "<redacted>")
    .replaceAll(creds.password, "<redacted>")
    .replace(/\d{5,}/g, "<id>");
}

export interface StepContext {
  creds: Credentials;
  send: typeof fetch;
  /** Prints a line with credentials and account IDs redacted. */
  print: (line: string) => void;
}

/** Runs a step and saves its raw exchanges to spike/out/<name>.json. */
export async function runStep(
  name: string,
  step: (ctx: StepContext) => Promise<void>,
): Promise<void> {
  let creds: Credentials;
  try {
    creds = readCredentials(process.env);
  } catch (e) {
    console.error(e instanceof Error ? e.message : "Bad credentials");
    process.exitCode = 1;
    return;
  }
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
    await step({ creds, send, print });
  } catch (e) {
    // Print only a redacted message: tsdav's errors include account URLs.
    const cause = e instanceof Error && e.cause ? ` (${e.cause})` : "";
    print(`FAILED: ${e instanceof Error ? e.message : e}${cause}`);
    process.exitCode = 1;
  } finally {
    const dir = fileURLToPath(new URL("../out/", import.meta.url));
    mkdirSync(dir, { recursive: true });
    writeFileSync(`${dir}${name}.json`, JSON.stringify(exchanges, null, 2), {
      mode: 0o600,
    });
    console.log(`Raw responses: spike/out/${name}.json`);
  }
}
