import { shutdownHandler, startApp } from "./app.js";
import { ConfigError, loadConfig } from "./config.js";
import { errorName, jsonLog } from "./log.js";

try {
  const app = await startApp(loadConfig(), { log: jsonLog });
  const shutdown = shutdownHandler(app.close, (code) => process.exit(code));
  // Node is PID 1 in the container, where unhandled signals are ignored.
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
} catch (e) {
  // Only a ConfigError's message is known to hold no secret.
  const code = (e as { code?: unknown }).code;
  const msg =
    e instanceof ConfigError
      ? e.message
      : `startup failed: ${errorName(e)}${typeof code === "string" ? ` ${code}` : ""}`;
  console.error(JSON.stringify({ level: "fatal", msg }));
  process.exit(1);
}
