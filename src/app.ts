/** Wires the core to the HTTP front, and takes it down again. */
import { mkdirSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { type ClientRegistry, loadClientRegistry } from "./auth.js";
import { type Cache, openCache } from "./cache/cache.js";
import { type CalDavClient, createCalDavClient } from "./caldav/client.js";
import { type Config, ConfigError } from "./config.js";
import { createHttpServer } from "./http.js";
import { errorName, type Log } from "./log.js";
import { createMcpServer } from "./mcp/server.js";
import { health } from "./ops/health.js";
import { createPager } from "./ops/pager.js";
import { createQuery, type Query } from "./query/query.js";
import { createSync } from "./sync/sync.js";

const DAY = 86_400_000;
/** Short of the 10 s that `docker stop` allows. */
const SHUTDOWN_MS = 8000;
/** What requests in progress get before close() cuts every connection. */
const GRACE_MS = 1000;

export interface App {
  port: number;
  close(): Promise<void>;
}

export interface AppOptions {
  log: Log;
  client?: CalDavClient;
  /** Sends the healthchecks.io pings. */
  pingFetch?: typeof fetch;
}

async function readRegistry(path: string): Promise<ClientRegistry> {
  try {
    return await loadClientRegistry(path);
  } catch (e) {
    // The registry's own messages quote nothing of the file.
    const why = (e as NodeJS.ErrnoException).code ?? (e as Error).message;
    throw new ConfigError(`CLIENT_REGISTRY_PATH: cannot load: ${why}`);
  }
}

function openDataCache(dataDir: string): Cache {
  try {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    return openCache(join(dataDir, "cache.db"));
  } catch (e) {
    // The code only: the message can hold the path.
    const why = (e as NodeJS.ErrnoException).code ?? errorName(e);
    throw new ConfigError(`DATA_DIR: cannot open the cache: ${why}`);
  }
}

/**
 * The first query after a start takes seconds, as it expands every resource.
 * One day is enough for that, and within any configured maximum.
 */
export async function warmUp(
  query: Pick<Query, "listEvents">,
  log: Log,
): Promise<void> {
  const start = new Date();
  const end = new Date(start.getTime() + DAY);
  try {
    await query.listEvents({ start, end }, undefined);
  } catch (e) {
    log({ level: "error", msg: "warm-up failed", error: errorName(e) });
  }
}

export async function startApp(
  config: Config,
  {
    log,
    client = createCalDavClient({
      appleId: config.appleId,
      appPassword: config.appPassword,
    }),
    pingFetch = fetch,
  }: AppOptions,
): Promise<App> {
  const registry = await readRegistry(config.clientRegistryPath);
  const cache = openDataCache(config.dataDir);
  const mode = config.syncMode;
  const pager = createPager({
    url: config.healthPingUrl,
    mode,
    log,
    fetch: pingFetch,
  });
  const sync = createSync({ client, cache, mode, log, onPass: pager.passed });
  const query = createQuery({
    cache,
    mode,
    syncFailureUnrecorded: sync.failureUnrecorded,
    referenceZone: config.referenceZone,
    maxWindowDays: config.maxWindowDays,
  });
  const server = createHttpServer({
    registry,
    log,
    health: () => health(sync.status(), mode, Date.now()),
    mcpServer: (c) => createMcpServer(c, { query, sync, mode, log }),
  });

  let closing = false;
  async function close(): Promise<void> {
    closing = true;
    pager.stop();
    // server.close() waits for connections that are idle or half-sent.
    const grace = setTimeout(() => server.closeAllConnections(), GRACE_MS);
    const closed = new Promise<void>((done) => server.close(() => done()));
    await sync.stop();
    await closed;
    clearTimeout(grace);
    cache.close();
  }

  // Before the first sync: a port conflict must send iCloud nothing.
  try {
    await new Promise<void>((done, fail) => {
      server.once("error", fail);
      server.listen(config.port, () => {
        server.off("error", fail);
        done();
      });
    });
  } catch (e) {
    await close();
    throw e;
  }

  // Once for a cache kept from before, and once for what the first check got.
  if (cache.calendars().length) void warmUp(query, log);
  sync.start();
  void sync.check().then(() => (closing ? undefined : warmUp(query, log)));

  const { port } = server.address() as AddressInfo;
  log({ msg: "listening", port });
  return { port, close };
}

/** What a stop signal runs. Neither a second one nor a hang can block exit. */
export function shutdownHandler(
  close: () => Promise<void>,
  exit: (code: number) => void,
): () => void {
  let closing = false;
  return () => {
    if (closing) {
      exit(1);
      return;
    }
    closing = true;
    const timer = setTimeout(() => exit(1), SHUTDOWN_MS);
    close()
      .then(
        () => exit(0),
        () => exit(1),
      )
      .finally(() => clearTimeout(timer));
  };
}
