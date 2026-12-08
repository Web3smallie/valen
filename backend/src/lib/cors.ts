/**
 * Exact-origin CORS for the public REST API (hand-rolled: no new
 * dependencies). Configured by VALEN_CORS_ORIGINS, a comma-separated
 * allowlist of full origins (`https://app.example.com`).
 *
 * Rules:
 * - Request origins match allowlist entries exactly (no suffix or
 *   wildcard matching). A configured `*` is ignored, never emitted.
 * - Allowed origins are echoed back; `Vary: Origin` rides every
 *   response while CORS is configured.
 * - Preflights (OPTIONS) answer 204 with GET, POST, OPTIONS and the
 *   Content-Type header on match; without a match they still answer
 *   204 but carry no allow-list headers, so the browser denies.
 * - No credentials: Access-Control-Allow-Credentials is never sent.
 * - Unset or empty VALEN_CORS_ORIGINS disables CORS entirely (local
 *   development and same-origin deployments behave as before).
 */
import type { FastifyInstance, FastifyRequest } from "fastify";

export const CORS_ALLOW_METHODS = "GET, POST, OPTIONS";
export const CORS_ALLOW_HEADERS = "Content-Type";

/**
 * Parse the allowlist. Trims entries, drops empties and `*` (a wildcard
 * is never a valid exact origin, so it can only be a misconfiguration).
 */
export function parseCorsOrigins(rawValue: string | undefined): readonly string[] {
  if (rawValue === undefined) return [];
  return rawValue
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "" && entry !== "*");
}

/** Exact allowlist match — no wildcards, no suffix matching. */
export function isOriginAllowed(origin: string, allowedOrigins: readonly string[]): boolean {
  return allowedOrigins.includes(origin);
}

function requestOrigin(req: FastifyRequest): string | undefined {
  const value = req.headers.origin;
  if (Array.isArray(value)) return value[0];
  return value;
}

/**
 * Register CORS handling on the app. With an empty allowlist this is a
 * deliberate no-op: no headers are added and OPTIONS routing is untouched.
 */
export function registerCors(app: FastifyInstance, rawValue: string | undefined): void {
  const origins = parseCorsOrigins(rawValue);
  if (origins.length === 0) return;
  app.addHook("onRequest", async (req, reply): Promise<void> => {
    reply.header("Vary", "Origin");
    const origin = requestOrigin(req);
    const allowed = origin !== undefined && isOriginAllowed(origin, origins);
    if (allowed) {
      reply.header("Access-Control-Allow-Origin", origin);
    }
    if (req.method === "OPTIONS") {
      if (allowed) {
        reply.header("Access-Control-Allow-Methods", CORS_ALLOW_METHODS);
        reply.header("Access-Control-Allow-Headers", CORS_ALLOW_HEADERS);
      }
      reply.code(204).send();
    }
  });
}
