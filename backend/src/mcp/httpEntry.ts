/**
 * Production HTTP entry: `node dist/mcp/httpEntry.js` (npm script
 * `mcp:http`). Serves the same six tools as the stdio entry over
 * Streamable HTTP in STATELESS mode (no sessions, no sticky state —
 * safe behind Render's sleep/wake cycle).
 *
 * - POST/GET/DELETE /mcp : MCP protocol (bearer auth required)
 * - GET /health          : liveness probe (open, no secrets)
 *
 * Request gates run in order on /mcp: Host allowlist, Origin allowlist
 * (absent Origin is allowed — server-to-server MCP clients omit it),
 * then bearer token. Failures answer 400/403/401 without touching the
 * MCP stack. Startup is fail-closed like stdio: missing token, bad
 * port, or a failed self-check exits before listening.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { pathToFileURL } from "node:url";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { type Server } from "@modelcontextprotocol/sdk/server/index.js";
import { liveArcFinalityReader, preferIpv4Dns } from "./chain.js";
import { getConfiguredHosts, getHttpPort, getMcpAuthToken } from "./env.js";
import { buildLiveDeps } from "./liveDeps.js";
import { runSelfCheck, StartupError } from "./selfCheck.js";
import { createMcpServer, log } from "./server.js";

/** Loopback is always acceptable (local operation); anything else must be configured. */
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

/** Host header → lowercase bare host, or null when missing/malformed. */
export function parseHostHeader(value: string | undefined): string | null {
  if (typeof value !== "string" || value.trim() === "") return null;
  const trimmed = value.trim().toLowerCase();
  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]");
    if (end === -1) return null;
    return trimmed.slice(1, end);
  }
  const host = trimmed.split(":", 1)[0] as string;
  return host === "" ? null : host;
}

export function isHostAllowed(host: string | null, configuredHosts: readonly string[]): boolean {
  if (host === null) return false;
  if (LOOPBACK_HOSTS.has(host)) return true;
  return configuredHosts.includes(host);
}

/**
 * Origin gate: absent/empty Origin is allowed (server-to-server MCP
 * clients omit it). A present Origin must parse and name an allowed
 * host over https — http only for loopback (local development).
 */
export function isOriginAllowed(origin: string | undefined, configuredHosts: readonly string[]): boolean {
  if (origin === undefined || origin.trim() === "") return true;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  const allowed = LOOPBACK_HOSTS.has(host) || configuredHosts.includes(host);
  if (!allowed) return false;
  if (parsed.protocol === "https:") return true;
  return parsed.protocol === "http:" && LOOPBACK_HOSTS.has(host);
}

/** Constant-time bearer comparison over SHA-256 digests (no length leak). */
export function isBearerAuthorized(header: string | undefined, expectedToken: string): boolean {
  if (typeof header !== "string") return false;
  const match = /^Bearer (.+)$/.exec(header);
  if (match === null) return false;
  const presented = (match[1] as string).trim();
  if (presented === "") return false;
  const a = createHash("sha256").update(presented, "utf8").digest();
  const b = createHash("sha256").update(expectedToken, "utf8").digest();
  return timingSafeEqual(a, b);
}

export interface HttpHandlerDeps {
  /** Fresh server per request: stateless transports are single-use by SDK contract. */
  readonly createServer: () => Server;
  readonly expectedToken: string;
  readonly configuredHosts: readonly string[];
  readonly chainId: number;
}

function json(res: ServerResponse, status: number, body: Record<string, unknown>, headers: Record<string, string> = {}): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(payload), ...headers });
  res.end(payload);
}

function errorBody(code: string, message: string): Record<string, unknown> {
  return { error: { code, message } };
}

export function createRequestHandler(deps: HttpHandlerDeps): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return async (req, res) => {
    let pathname = "";
    try {
      pathname = new URL(req.url ?? "/", "http://internal").pathname;
    } catch {
      json(res, 400, errorBody("bad_request", "malformed request URL"));
      return;
    }

    if (req.method === "GET" && pathname === "/health") {
      json(res, 200, { status: "ok", service: "valen-mcp", transport: "streamable-http", chainId: deps.chainId });
      return;
    }

    if (pathname !== "/mcp") {
      json(res, 404, errorBody("not_found", "unknown path"));
      return;
    }
    if (req.method !== "GET" && req.method !== "POST" && req.method !== "DELETE") {
      json(res, 405, errorBody("method_not_allowed", "use GET, POST, or DELETE on /mcp"));
      return;
    }

    const host = parseHostHeader(req.headers.host);
    if (!isHostAllowed(host, deps.configuredHosts)) {
      json(res, 403, errorBody("forbidden", "untrusted Host"));
      return;
    }
    const origin = Array.isArray(req.headers.origin) ? req.headers.origin[0] : req.headers.origin;
    if (!isOriginAllowed(origin, deps.configuredHosts)) {
      json(res, 403, errorBody("forbidden", "untrusted Origin"));
      return;
    }
    const authorization = Array.isArray(req.headers.authorization)
      ? req.headers.authorization[0]
      : req.headers.authorization;
    if (!isBearerAuthorized(authorization, deps.expectedToken)) {
      json(
        res,
        401,
        errorBody("unauthorized", "valid bearer token required"),
        { "www-authenticate": 'Bearer realm="valen-mcp"' }
      );
      return;
    }

    // Stateless mode: one fresh transport + server per request (the SDK
    // rejects a reused stateless transport). Cleanup rides res 'close',
    // which fires exactly once when the HTTP transaction ends.
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    const server = deps.createServer();
    res.on("close", () => {
      transport.close().catch(() => undefined);
      server.close().catch(() => undefined);
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log(`http transport error: ${message.slice(0, 200)}`);
      if (!res.headersSent) {
        json(res, 500, errorBody("internal", "mcp transport error"));
      }
    }
  };
}

async function main(): Promise<void> {
  let token: string;
  let port: number;
  try {
    token = getMcpAuthToken();
    port = getHttpPort();
  } catch (error) {
    console.error(`[valen-mcp] refusing to start: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
  const configuredHosts = getConfiguredHosts();

  preferIpv4Dns();
  const reader = liveArcFinalityReader();
  // Boot retries: a hosted process should ride out a rate-limit blip at
  // startup instead of crash-looping. Still fail-closed after 3 attempts.
  let checked: Awaited<ReturnType<typeof runSelfCheck>> | null = null;
  let lastError = "";
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      checked = await runSelfCheck(reader);
      break;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      if (attempt < 3) {
        log(`self-check attempt ${attempt}/3 failed; retrying in 10s`);
        await new Promise((resolve) => setTimeout(resolve, 10000));
      }
    }
  }
  if (checked === null) {
    console.error(`[valen-mcp] startup self-check failed: ${lastError}`);
    process.exit(1);
  }

  const deps = buildLiveDeps(reader, checked);
  const handler = createRequestHandler({
    createServer: () => createMcpServer(deps),
    expectedToken: token,
    configuredHosts,
    chainId: checked.chainId,
  });
  const httpServer = createServer((req, res) => {
    handler(req, res).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      log(`request handler error: ${message.slice(0, 200)}`);
      if (!res.headersSent) {
        json(res, 500, errorBody("internal", "request handling failed"));
      }
    });
  });

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`received ${signal}, draining...`);
    const force = setTimeout(() => {
      log("shutdown timed out, forcing exit");
      process.exit(1);
    }, 10000);
    force.unref();
    // Per-request servers/transports die with their own res 'close';
    // draining the listener is the whole graceful path here.
    httpServer.close(() => {
      clearTimeout(force);
      process.exit(0);
    });
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(port, "0.0.0.0", () => {
      httpServer.off("error", reject);
      resolve();
    });
  });
  const hosts = configuredHosts.length > 0 ? configuredHosts.join(",") : "(loopback only)";
  log(`serving 6 tools over Streamable HTTP on 0.0.0.0:${port} (ABI ${checked.version}, auth on, hosts ${hosts})`);
}

const invokedDirectly = process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url;
if (invokedDirectly) {
  main().catch((error: unknown) => {
    const message = error instanceof Error && !(error instanceof StartupError) ? `: ${error.message}` : "";
    console.error(`[valen-mcp] fatal${message}`);
    process.exit(1);
  });
}
