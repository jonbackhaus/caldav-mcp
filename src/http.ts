/**
 * The HTTP front: one stateless MCP endpoint, where every request authenticates
 * and gets its own server and transport (ADR-0001 D2, D3), and /health, which
 * needs no token (D9).
 */
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { authenticate, type Client, type ClientRegistry } from "./auth.js";
import { errorName, type Log } from "./log.js";
import type { Health } from "./ops/health.js";

/** Far more than any tool's arguments need. */
export const MAX_BODY_BYTES = 64 * 1024;

export interface HttpOptions {
  registry: ClientRegistry;
  mcpServer: (client: Client) => McpServer;
  log: Log;
  /** Only reads memory: anyone can ask, as often as they like. */
  health: () => Health;
}

/** An answer to a request that never reaches MCP. */
function refuse(
  res: ServerResponse,
  status: number,
  headers: Record<string, string> = {},
  body?: object,
): void {
  res.writeHead(status, {
    ...headers,
    ...(body ? { "content-type": "application/json" } : {}),
  });
  res.end(body ? JSON.stringify(body) : undefined);
}

/** The body, or undefined if it is too long; the rest is then discarded. */
function readBody(req: IncomingMessage): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_BODY_BYTES) chunks.push(chunk);
      else resolve(undefined);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString()));
    req.on("error", reject);
  });
}

export function createHttpServer({
  registry,
  mcpServer,
  log,
  health,
}: HttpOptions): Server {
  async function mcp(req: IncomingMessage, res: ServerResponse) {
    // Before the body is read, and with one answer for every reason.
    const auth = authenticate(registry, req.headers.authorization);
    if (!auth.ok) {
      refuse(res, 401, { "www-authenticate": "Bearer", connection: "close" });
      return;
    }
    const text = await readBody(req);
    if (text === undefined) {
      refuse(res, 413, { connection: "close" });
      return;
    }
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      // The parser's own message quotes the text.
      refuse(
        res,
        400,
        {},
        {
          jsonrpc: "2.0",
          error: { code: -32700, message: "Parse error" },
          id: null,
        },
      );
      return;
    }
    // MCP has no batching, and one batch of calls can exhaust the heap.
    if (Array.isArray(body)) {
      refuse(
        res,
        400,
        {},
        {
          jsonrpc: "2.0",
          error: { code: -32600, message: "Invalid Request" },
          id: null,
        },
      );
      return;
    }
    const server = mcpServer(auth.client);
    // Without a sessionIdGenerator the transport is stateless.
    const transport = new StreamableHTTPServerTransport({
      enableJsonResponse: true,
    });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  }

  function reportHealth(res: ServerResponse): void {
    const { code, body } = health();
    res.writeHead(code, {
      "cache-control": "no-store",
      "content-type": "application/json",
    });
    res.end(JSON.stringify(body));
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const [path] = (req.url ?? "").split("?");
    if (path === "/health") {
      // Node sends no body in answer to HEAD.
      if (req.method === "GET" || req.method === "HEAD") reportHealth(res);
      else refuse(res, 405, { allow: "GET, HEAD" });
    } else if (path !== "/mcp") refuse(res, 404);
    else if (req.method !== "POST") refuse(res, 405, { allow: "POST" });
    else await mcp(req, res);
  }

  return createServer((req, res) => {
    handle(req, res).catch((e: unknown) => {
      log({ level: "error", msg: "request failed", error: errorName(e) });
      if (res.headersSent) res.destroy();
      else refuse(res, 500, { connection: "close" });
    });
  });
}
