/**
 * The real entry point in a child process. It is compiled here, as dist/ may not
 * exist, and runs with a preload that makes reaching the network impossible.
 */
import {
  type ChildProcessWithoutNullStreams,
  execFileSync,
  spawn,
} from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("..", import.meta.url));

/** No socket can connect; fetch fails a moment later, as a dead network does. */
const PRELOAD = `
import net from "node:net";
net.Socket.prototype.connect = () => {
  throw new Error("network blocked in tests");
};
globalThis.fetch = (input) => {
  // Records the call and answers itself: iCloud with a 401, all else with OK.
  if (process.env.TEST_RECORD_FETCH) {
    const url = String(input?.url ?? input);
    process.stdout.write("fetch " + url + "\\n");
    const icloud = new URL(url).hostname.endsWith("icloud.com");
    return Promise.resolve(new Response("OK", { status: icloud ? 401 : 200 }));
  }
  return new Promise((_, reject) =>
    setTimeout(() => reject(new TypeError("blocked")), 50),
  );
};
if (process.env.TEST_ANY_PORT) {
  const listen = net.Server.prototype.listen;
  net.Server.prototype.listen = function (_, ...rest) {
    return listen.call(this, 0, ...rest);
  };
}
`;

let dir: string;
let child: ChildProcessWithoutNullStreams | undefined;

beforeAll(() => {
  // Inside node_modules' parent, so that the packages resolve.
  const cache = join(root, "node_modules", ".cache");
  mkdirSync(cache, { recursive: true });
  dir = mkdtempSync(join(cache, "main-test-"));
  execFileSync(
    process.execPath,
    [
      join(root, "node_modules", "typescript", "bin", "tsc"),
      "-p",
      join(root, "tsconfig.json"),
      "--outDir",
      join(dir, "out"),
    ],
    { cwd: root },
  );
  writeFileSync(join(dir, "package.json"), '{"type":"module"}');
  writeFileSync(join(dir, "preload.mjs"), PRELOAD);
  writeFileSync(join(dir, "clients.json"), "[]");
}, 60_000);

afterEach(() => {
  child?.kill("SIGKILL");
  child = undefined;
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

function run(env: Record<string, string>) {
  const started = spawn(
    process.execPath,
    [
      "--import",
      pathToFileURL(join(dir, "preload.mjs")).href,
      join(dir, "out", "main.js"),
    ],
    // Nothing is inherited, so no real credential can get in.
    {
      env: {
        ICLOUD_APPLE_ID: "someone@example.com",
        ICLOUD_APP_PASSWORD: "synthetic-password",
        CLIENT_REGISTRY_PATH: join(dir, "clients.json"),
        DATA_DIR: join(dir, "data"),
        ...env,
      },
    },
  );
  child = started;
  const output = { out: "", err: "" };
  started.stdout.on("data", (d) => {
    output.out += d;
  });
  started.stderr.on("data", (d) => {
    output.err += d;
  });
  const exited = new Promise<{ code: number | null; signal: string | null }>(
    (done) => started.on("close", (code, signal) => done({ code, signal })),
  );
  /** Resolves when stdout holds `text`; fails if the process ends first. */
  const logged = (text: string) =>
    Promise.race([
      new Promise<void>((done) => {
        const look = () => {
          if (output.out.includes(text)) done();
        };
        started.stdout.on("data", look);
        look();
      }),
      exited.then(() => {
        throw new Error(`exited before "${text}": ${output.err}`);
      }),
    ]);
  return { process: started, output, exited, logged };
}

describe("main", { timeout: 30_000 }, () => {
  it("exits non-zero on bad configuration", async () => {
    const main = run({ ICLOUD_APP_PASSWORD: "" });
    expect(await main.exited).toEqual({ code: 1, signal: null });
    expect(main.output.err).toContain('"level":"fatal"');
    expect(main.output.err).toContain("ICLOUD_APP_PASSWORD");
  });

  it("exits non-zero if the port is taken", async () => {
    const other = createServer();
    await new Promise<void>((r) => other.listen(0, r));
    const { port } = other.address() as AddressInfo;
    const main = run({ PORT: String(port) });
    expect(await main.exited).toEqual({ code: 1, signal: null });
    expect(main.output.err).toContain("EADDRINUSE");
    other.close();
  });

  it("sends the pings with the real fetch", async () => {
    const url = "https://hc.invalid/synthetic-ping";
    const main = run({
      TEST_ANY_PORT: "1",
      TEST_RECORD_FETCH: "1",
      HEALTHCHECK_PING_URL: url,
    });
    await main.logged(`fetch ${url}/fail\n`);
  });

  it.each(["SIGTERM", "SIGINT"] as const)("exits cleanly on %s", async (s) => {
    const main = run({ TEST_ANY_PORT: "1" });
    await main.logged('"msg":"listening"');
    // Logged a timer later, when the signal handlers are surely in place.
    await main.logged('"msg":"sync pass failed"');
    main.process.kill(s);
    expect(await main.exited).toEqual({ code: 0, signal: null });
  });
});
