/** Startup configuration, read from the environment (see D10 in ADR-0001). */
export interface Config {
  appleId: string;
  /** iCloud app-specific password. Never log or echo this. */
  appPassword: string;
  clientRegistryPath: string;
  port: number;
  dataDir: string;
  healthPingUrl: string | undefined;
  syncMode: "auto" | "manual";
  /** IANA zone for all-day and floating events (D6). */
  referenceZone: string;
  maxWindowDays: number;
}

/** Thrown for bad configuration. Messages name variables, never values. */
export class ConfigError extends Error {
  override name = "ConfigError";
}

type Env = Record<string, string | undefined>;

function isIanaZone(name: string): boolean {
  // Newer runtimes also accept bare offsets, which the expansion does not.
  if (!/^[A-Za-z]/.test(name)) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

/** Credentials in a URL are refused too: fetch won't send such a request. */
function isHttpsUrl(value: string): boolean {
  try {
    const { protocol, username, password } = new URL(value);
    return protocol === "https:" && !username && !password;
  } catch {
    return false;
  }
}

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
    // Number() also takes forms that the image's HEALTHCHECK cannot use.
    port = /^\d+$/.test(rawPort) ? Number(rawPort) : 0;
    if (port < 1 || port > 65535) {
      problems.push("PORT must be an integer between 1 and 65535");
    }
  }

  const syncMode = env.SYNC_MODE?.trim() || "auto";
  if (syncMode !== "auto" && syncMode !== "manual") {
    problems.push("SYNC_MODE must be auto or manual");
  }

  const referenceZone = env.REFERENCE_TIME_ZONE?.trim() || "America/New_York";
  if (!isIanaZone(referenceZone)) {
    problems.push("REFERENCE_TIME_ZONE must be an IANA time zone name");
  }

  const maxWindowDays = Number(env.MAX_WINDOW_DAYS?.trim() || 366);
  if (!Number.isInteger(maxWindowDays) || maxWindowDays < 1) {
    problems.push("MAX_WINDOW_DAYS must be a positive integer");
  }

  const healthPingUrl = env.HEALTHCHECK_PING_URL?.trim();
  if (healthPingUrl === "") {
    // A failed secret read must not quietly turn paging off.
    problems.push("HEALTHCHECK_PING_URL is set but empty");
  } else if (healthPingUrl !== undefined && !isHttpsUrl(healthPingUrl)) {
    problems.push("HEALTHCHECK_PING_URL must be an https URL");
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
    healthPingUrl,
    syncMode: syncMode as Config["syncMode"],
    referenceZone,
    maxWindowDays,
  };
}
