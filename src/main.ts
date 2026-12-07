import { ConfigError, loadConfig } from "./config.js";
import { VERSION } from "./version.js";

try {
  const config = loadConfig();
  // The MCP server (cm-4gt.4) starts here. Log ids/ports only, never secrets.
  console.log(
    JSON.stringify({ msg: "config ok", version: VERSION, port: config.port }),
  );
} catch (e) {
  if (e instanceof ConfigError) {
    console.error(JSON.stringify({ level: "fatal", msg: e.message }));
    process.exit(1);
  }
  throw e;
}
