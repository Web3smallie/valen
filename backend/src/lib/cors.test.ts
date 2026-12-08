/**
 * CORS tests: pure allowlist parsing plus end-to-end header behavior
 * over Fastify's inject transport (no sockets, no network).
 */
import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { isOriginAllowed, parseCorsOrigins, registerCors } from "./cors.js";

const APP = "https://app.valen.example.com";
const ADMIN = "https://admin.valen.example.com";

async function buildApp(rawValue: string | undefined) {
  const app = Fastify({ logger: false });
  registerCors(app, rawValue);
  app.get("/pool", async () => ({ ok: true }));
  await app.ready();
  return app;
}

describe("parseCorsOrigins", () => {
  it("parses comma-separated origins, trimming and dropping empties", () => {
    expect(parseCorsOrigins(undefined)).toEqual([]);
    expect(parseCorsOrigins("")).toEqual([]);
    expect(parseCorsOrigins(` ${APP} ,, ${ADMIN} `)).toEqual([APP, ADMIN]);
  });

  it("drops wildcard entries instead of emitting them", () => {
    expect(parseCorsOrigins("*")).toEqual([]);
    expect(parseCorsOrigins(`*,${APP}`)).toEqual([APP]);
  });
});

describe("isOriginAllowed", () => {
  it("matches exactly, never by suffix", () => {
    expect(isOriginAllowed(APP, [APP])).toBe(true);
    expect(isOriginAllowed("https://app.valen.example.com.evil.com", [APP])).toBe(false);
    expect(isOriginAllowed("https://evil.com", [APP])).toBe(false);
    expect(isOriginAllowed("http://app.valen.example.com", [APP])).toBe(false);
  });
});

describe("registerCors disabled", () => {
  it("adds no CORS headers when the allowlist is empty", async () => {
    const app = await buildApp(undefined);
    try {
      const res = await app.inject({ method: "GET", url: "/pool", headers: { origin: APP } });
      expect(res.statusCode).toBe(200);
      expect(res.headers["access-control-allow-origin"]).toBeUndefined();
      expect(res.headers["vary"]).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it("leaves OPTIONS routing untouched when disabled", async () => {
    const app = await buildApp("  ");
    try {
      const res = await app.inject({ method: "OPTIONS", url: "/pool", headers: { origin: APP } });
      expect(res.statusCode).not.toBe(204);
      expect(res.headers["access-control-allow-origin"]).toBeUndefined();
    } finally {
      await app.close();
    }
  });
});

describe("registerCors enabled", () => {
  it("echoes a matching origin with Vary on plain requests", async () => {
    const app = await buildApp(`${APP},${ADMIN}`);
    try {
      const res = await app.inject({ method: "GET", url: "/pool", headers: { origin: ADMIN } });
      expect(res.statusCode).toBe(200);
      expect(res.headers["access-control-allow-origin"]).toBe(ADMIN);
      expect(res.headers["vary"]).toBe("Origin");
      expect(res.headers["access-control-allow-credentials"]).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it("sends Vary without an allow-origin on mismatch or absent origin", async () => {
    const app = await buildApp(APP);
    try {
      const mismatch = await app.inject({ method: "GET", url: "/pool", headers: { origin: "https://evil.com" } });
      expect(mismatch.headers["access-control-allow-origin"]).toBeUndefined();
      expect(mismatch.headers["vary"]).toBe("Origin");
      const absent = await app.inject({ method: "GET", url: "/pool" });
      expect(absent.headers["access-control-allow-origin"]).toBeUndefined();
      expect(absent.headers["vary"]).toBe("Origin");
    } finally {
      await app.close();
    }
  });

  it("answers matching preflights with 204 and the exact method/header set", async () => {
    const app = await buildApp(APP);
    try {
      const res = await app.inject({
        method: "OPTIONS",
        url: "/pool",
        headers: { origin: APP, "access-control-request-method": "GET" },
      });
      expect(res.statusCode).toBe(204);
      expect(res.headers["access-control-allow-origin"]).toBe(APP);
      expect(res.headers["access-control-allow-methods"]).toBe("GET, POST, OPTIONS");
      expect(res.headers["access-control-allow-headers"]).toBe("Content-Type");
      expect(res.headers["vary"]).toBe("Origin");
      expect(res.headers["access-control-allow-credentials"]).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it("answers mismatched preflights with 204 but no allow-list headers", async () => {
    const app = await buildApp(APP);
    try {
      const res = await app.inject({ method: "OPTIONS", url: "/pool", headers: { origin: "https://evil.com" } });
      expect(res.statusCode).toBe(204);
      expect(res.headers["access-control-allow-origin"]).toBeUndefined();
      expect(res.headers["access-control-allow-methods"]).toBeUndefined();
      expect(res.headers["access-control-allow-headers"]).toBeUndefined();
    } finally {
      await app.close();
    }
  });
});
