/**
 * Valen dashboard production server (Render free Web Service).
 *
 * Serves the existing Vite build from frontend/dist/ over Node's built-in
 * http module — no dependencies. React Router (BrowserRouter) needs SPA
 * fallback, so any GET path that is not a real file returns index.html.
 *
 * - Binds 0.0.0.0 on Render's PORT (refuses to boot on a bad port).
 * - GET /health answers 200 with a tiny JSON body and zero disk I/O, so
 *   it is cheap enough for external uptime monitors to poll. Note that
 *   external monitoring keeps a free service awake only while it sends
 *   traffic: it does not guarantee uninterrupted availability and does
 *   not override Render's free-tier sleep or monthly instance-hour
 *   limits — awake time still consumes the shared 750-hour budget.
 * - Hashed /assets/* files are immutable (1-year cache); index.html and
 *   SPA fallbacks are never cached, so deploys take effect immediately.
 * - Paths are decoded and contained inside dist/ (traversal → 404);
 *   failures never leak stack traces or filesystem paths.
 */
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { dirname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "dist");
const INDEX = join(ROOT, "index.html");

const CONTENT_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".map": "application/json; charset=utf-8",
};

function contentType(file) {
  const dot = file.lastIndexOf(".");
  const ext = dot === -1 ? "" : file.slice(dot).toLowerCase();
  return CONTENT_TYPES[ext] ?? "application/octet-stream";
}

function cacheControl(file) {
  // Vite emits content-hashed names under assets/ — immutable forever.
  // Everything else (entry HTML included) must revalidate on each deploy.
  return file.startsWith(join(ROOT, "assets") + sep)
    ? "public, max-age=31536000, immutable"
    : "no-cache";
}

/** Map a request path to a file inside dist/, or null when it escapes. */
function resolveFile(pathname) {
  const joined = join(ROOT, pathname);
  const normalized = normalize(joined);
  if (normalized !== ROOT && !normalized.startsWith(ROOT + sep)) return null;
  if (normalized.endsWith(sep)) return join(normalized, "index.html");
  return normalized;
}

function getPort() {
  const raw = process.env.PORT ?? "3000";
  if (!/^\d+$/.test(raw)) {
    console.error(`[valen-frontend] refusing to start: PORT is not a number`);
    process.exit(1);
  }
  const port = Number.parseInt(raw, 10);
  if (port < 1 || port > 65535) {
    console.error(`[valen-frontend] refusing to start: PORT out of range`);
    process.exit(1);
  }
  return port;
}

const server = createServer(async (req, res) => {
  try {
    let pathname;
    try {
      pathname = new URL(req.url ?? "/", "http://internal").pathname;
    } catch {
      res.writeHead(400, { "content-type": "text/plain" }).end("bad request");
      return;
    }

    if (req.method === "GET" && pathname === "/health") {
      const body = '{"status":"ok","service":"valen-frontend"}';
      res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) }).end(body);
      return;
    }
    if (req.method !== "GET") {
      res.writeHead(405, { allow: "GET" }).end();
      return;
    }

    let decoded;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      res.writeHead(400, { "content-type": "text/plain" }).end("bad request");
      return;
    }
    const file = decoded === "/" ? INDEX : resolveFile(decoded);
    if (file === null) {
      res.writeHead(404, { "content-type": "text/plain" }).end("not found");
      return;
    }
    try {
      const body = await readFile(file);
      // Never serve a directory listing: directories fall through to the SPA entry.
      res.writeHead(200, { "content-type": contentType(file), "cache-control": cacheControl(file) }).end(body);
    } catch {
      // Unknown route (React Router path) or stale asset link: SPA fallback.
      try {
        const body = await readFile(INDEX);
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" }).end(body);
      } catch {
        res.writeHead(500, { "content-type": "text/plain" }).end("frontend build missing");
      }
    }
  } catch {
    if (!res.headersSent) {
      res.writeHead(500, { "content-type": "text/plain" }).end("internal error");
    }
  }
});

server.on("error", (error) => {
  console.error(`[valen-frontend] failed to listen: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});

const port = getPort();
server.listen(port, "0.0.0.0", () => {
  console.log(`[valen-frontend] serving dist/ on 0.0.0.0:${port}`);
});
