/** Startup configuration, read from the environment (see D10 in ADR-0001). */
export interface Config {
  appleId: string;
  /** iCloud app-specific password. Never log or echo this. */
  appPassword: string;
  clientRegistryPath: string;
  port: number;
  dataDir: string;
  healthPingUrl: string | undefined;
}

/** Thrown for bad configuration. Messages name variables, never values. */
export class ConfigError extends Error {
  override name = "ConfigError";
}

type Env = Record<string, string | undefined>;

export function loadConfig(env: Env = process.env): Config {
  const problems: string[] = [];

  const required = (name: string): string => {
    const v = env[name]?.trim();
    if (!v) {
      problems.push(`${name} is required but missing or empty`);
      return "";
    }
    return v;
  };

  const appleId = required("ICLOUD_APPLE_ID");
  const appPassword = required("ICLOUD_APP_PASSWORD");
  const clientRegistryPath = required("CLIENT_REGISTRY_PATH");

  let port = 8080;
  const rawPort = env.PORT?.trim();
  if (rawPort) {
    port = Number(rawPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      problems.push("PORT must be an integer between 1 and 65535");
    }
  }

  if (problems.length > 0) {
    throw new ConfigError(`Invalid configuration: ${problems.join("; ")}`);
  }

  return {
    appleId,
    appPassword,
    clientRegistryPath,
    port,
    dataDir: env.DATA_DIR?.trim() || "/data",
    healthPingUrl: env.HEALTHCHECK_PING_URL?.trim() || undefined,
  };
}
