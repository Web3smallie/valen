/**
 * Worker unit tests: startup config parsing (fail-closed), the secret-free
 * startup banner, and the open-loan live guard. Pure functions only — the
 * loop itself is verified by live dry-run runs, never by timers here.
 */
import { describe, expect, it } from "vitest";
import {
  buildStartupLines,
  DEFAULT_INTERVAL_SECONDS,
  parseWorkerConfig,
  WorkerConfigError,
} from "./worker.js";
import { evaluateOpenLoanCount } from "./workflow.js";

describe("parseWorkerConfig", () => {
  it("defaults to an hourly autonomous live loop over local stdio", () => {
    const config = parseWorkerConfig({});
    expect(config).toMatchObject({
      intervalSeconds: DEFAULT_INTERVAL_SECONDS,
      live: true,
      runOnce: false,
      valenMcp: null,
      backendUrl: null,
    });
    expect(DEFAULT_INTERVAL_SECONDS).toBe(3600);
  });

  it("parses interval, flags, remote MCP, and backend URL", () => {
    const config = parseWorkerConfig({
      VALEN_WORKER_INTERVAL_SECONDS: "120",
      VALEN_WORKER_LIVE: "TRUE",
      VALEN_WORKER_RUN_ONCE: "1",
      VALEN_MCP_URL: "https://valen-mcp.onrender.com/mcp",
      VALEN_MCP_AUTH_TOKEN: "tok",
      VALEN_BACKEND_URL: "https://valen-backend.onrender.com",
    });
    expect(config).toMatchObject({
      intervalSeconds: 120,
      live: true,
      runOnce: true,
      backendUrl: "https://valen-backend.onrender.com",
    });
    expect(config.valenMcp).toEqual({ url: "https://valen-mcp.onrender.com/mcp", authToken: "tok" });
  });

  it("treats explicit falsy live values as the dry-run override", () => {
    for (const value of ["0", "false", "FALSE", " 0 "]) {
      expect(parseWorkerConfig({ VALEN_WORKER_LIVE: value }).live).toBe(false);
    }
    expect(parseWorkerConfig({ VALEN_WORKER_LIVE: "" }).live).toBe(true);
    expect(parseWorkerConfig({ VALEN_WORKER_LIVE: "1" }).live).toBe(true);
  });

  it("refuses ambiguous live values instead of guessing", () => {
    for (const value of ["no", "yes", "2", "maybe"]) {
      expect(() => parseWorkerConfig({ VALEN_WORKER_LIVE: value })).toThrow(/ambiguous/);
    }
  });

  it("treats falsy run-once spellings as off", () => {
    for (const value of ["0", "false", "no", "yes", ""]) {
      expect(parseWorkerConfig({ VALEN_WORKER_RUN_ONCE: value }).runOnce).toBe(false);
    }
  });

  it("rejects bad intervals", () => {
    for (const value of ["abc", "1.5", "0", "59", "-60"]) {
      expect(() => parseWorkerConfig({ VALEN_WORKER_INTERVAL_SECONDS: value })).toThrow(WorkerConfigError);
    }
    expect(parseWorkerConfig({ VALEN_WORKER_INTERVAL_SECONDS: "60" }).intervalSeconds).toBe(60);
  });

  it("refuses half-configured remote MCP in both directions", () => {
    expect(() => parseWorkerConfig({ VALEN_MCP_URL: "https://mcp.example/mcp" })).toThrow(/without VALEN_MCP_AUTH_TOKEN/);
    expect(() => parseWorkerConfig({ VALEN_MCP_AUTH_TOKEN: "tok" })).toThrow(/without VALEN_MCP_URL/);
    expect(() => parseWorkerConfig({ VALEN_MCP_URL: "not-a-url", VALEN_MCP_AUTH_TOKEN: "tok" })).toThrow(/not a valid URL/);
    expect(() => parseWorkerConfig({ VALEN_MCP_URL: "ftp://mcp.example/x", VALEN_MCP_AUTH_TOKEN: "tok" })).toThrow(/http\(s\)/);
  });

  it("passes the token through exactly and rejects a bad backend URL", () => {
    const config = parseWorkerConfig({
      VALEN_MCP_URL: "https://mcp.example/mcp",
      VALEN_MCP_AUTH_TOKEN: "abc123",
    });
    expect(config.valenMcp?.authToken).toBe("abc123");
    expect(() => parseWorkerConfig({ VALEN_BACKEND_URL: "not-a-url" })).toThrow(/not a valid URL/);
  });
});

describe("buildStartupLines", () => {
  it("names the effective mode without ever containing secrets", () => {
    const lines = buildStartupLines(
      parseWorkerConfig({
        VALEN_WORKER_INTERVAL_SECONDS: "120",
        VALEN_WORKER_LIVE: "1",
        VALEN_MCP_URL: "https://valen-mcp.onrender.com/mcp",
        VALEN_MCP_AUTH_TOKEN: "super-secret-token-value",
        VALEN_BACKEND_URL: "https://valen-backend.onrender.com",
      })
    );
    const joined = lines.join("\n");
    expect(joined).toContain("interval=120s");
    expect(joined).toContain("live=true");
    expect(joined).toContain("remote valen-mcp.onrender.com");
    expect(joined).toContain("LIVE MODE (autonomous)");
    expect(joined).not.toContain("super-secret-token-value");
    const dry = buildStartupLines(parseWorkerConfig({ VALEN_WORKER_LIVE: "0" })).join("\n");
    expect(dry).toContain("local stdio");
    expect(dry).toContain("dry-run override");
  });
});

describe("evaluateOpenLoanCount", () => {
  it("passes only on zero open loans", () => {
    expect(evaluateOpenLoanCount(0)).toEqual({ ok: true, reason: null });
  });

  it("refuses any open loans", () => {
    expect(evaluateOpenLoanCount(2)).toEqual({ ok: false, reason: "2 open loan(s) already" });
  });

  it("fails closed on unknown counts", () => {
    expect(evaluateOpenLoanCount(null)).toEqual({ ok: false, reason: "open-loan count unavailable" });
  });
});
