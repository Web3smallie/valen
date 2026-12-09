/**
 * Production worker entry for the autonomous borrower agent (Render
 * Background Worker): `node dist/agent/worker.js` (npm script
 * `agent:worker`). Reuses runBorrowerWorkflow unchanged in shape — one
 * assess→decide→prepare→(optionally) broadcast cycle — and adds the
 * hosting shell around it: fixed-interval loop, graceful shutdown,
 * fail-closed startup validation, and structured operational logs.
 *
 * Autonomy shape (the worker is the autonomous runtime; the CLI keeps its
 * own dry-run default for humans):
 * - Live is the default: every cycle independently evaluates, prepares,
 *   signs, submits, and confirms eligible loan requests. Set
 *   VALEN_WORKER_LIVE=0 for a dry-run override (testing only).
 * - Live cycles additionally require zero open (non-terminal) loans via
 *   the open-loan guard, so restarts and retries can never stack duplicate
 *   loan requests. A crash between broadcast and receipt is equally safe:
 *   the next cycle sees the open loan and stands down.
 * - Every boot proves the borrower identity (pinned Agent 1 wallet) before
 *   the first cycle and refuses to start otherwise.
 * - Live startup proves the signing identity first (the pinned borrower
 *   wallet) and refuses otherwise. One instance only — never scale this
 *   worker horizontally: the nonce mutex and the guard are per-process.
 * - Owner-only steps (approveLoan, fundFromPool, attestations) have no
 *   code path here; they surface as ownerActions in the logs.
 * - Secrets (VALEN_MCP_AUTH_TOKEN, BORROWER_PRIVATE_KEY) travel only in
 *   environment and request headers — startup logs and summaries never
 *   contain them (unit-tested).
 *
 * Valen MCP selection: VALEN_MCP_URL (+ token) reaches the already-hosted
 * MCP over authenticated Streamable HTTP; unset means spawning the local
 * stdio server exactly like the CLI. VALEN_BACKEND_URL (optional) only
 * drives a warn-level /health dependency probe — the agent reads through
 * MCP and chain RPC, never through the backend REST API.
 */
import "./env.js";
import { pathToFileURL } from "node:url";
import { loadBorrowerAccount } from "./borrowerSigner.js";
import { runBorrowerWorkflow } from "./workflow.js";

export const DEFAULT_INTERVAL_SECONDS = 3600;
export const MIN_INTERVAL_SECONDS = 60;
/** Cap a draining cycle after SIGTERM/SIGINT before forcing exit. */
export const SHUTDOWN_GRACE_MS = 25000;
/** Generous: a sleeping free-tier backend can take ~20s+ to answer its first probe. */
export const BACKEND_PROBE_TIMEOUT_MS = 60000;

export class WorkerConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkerConfigError";
  }
}

export interface WorkerConfig {
  readonly intervalSeconds: number;
  readonly live: boolean;
  readonly runOnce: boolean;
  /** Null selects the local stdio spawn (CLI behavior). */
  readonly valenMcp: { readonly url: string; readonly authToken: string } | null;
  readonly backendUrl: string | null;
}

function parseFlag(rawValue: string | undefined): boolean {
  if (rawValue === undefined) return false;
  const normalized = rawValue.trim().toLowerCase();
  return normalized === "1" || normalized === "true";
}

/**
 * Live-mode flag: autonomous by default. Unset/empty and explicit
 * truthy values arm live execution; explicit falsy values select the
 * dry-run override; anything else refuses startup rather than guessing
 * about armed autonomy.
 */
function parseLiveFlag(rawValue: string | undefined): boolean {
  if (rawValue === undefined || rawValue.trim() === "") return true;
  const normalized = rawValue.trim().toLowerCase();
  if (normalized === "1" || normalized === "true") return true;
  if (normalized === "0" || normalized === "false") return false;
  throw new WorkerConfigError(
    `VALEN_WORKER_LIVE is ambiguous ("${rawValue.trim().slice(0, 20)}"): use "1" for live or "0" for dry-run`
  );
}

function optionalUrl(rawValue: string | undefined, name: string): string | null {
  if (rawValue === undefined || rawValue.trim() === "") return null;
  let parsed: URL;
  try {
    parsed = new URL(rawValue.trim());
  } catch {
    throw new WorkerConfigError(`${name} is not a valid URL`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new WorkerConfigError(`${name} must use http(s)`);
  }
  return rawValue.trim();
}

export interface ValenMcpRemote {
  readonly url: string;
  readonly authToken: string;
}

/**
 * Resolve hosted-MCP selection shared by the worker loop and the
 * single-run lifecycle command: both set, or neither (local stdio).
 * Half-configured pairs refuse rather than silently downgrading.
 */
export function resolveValenMcpRemote(env: NodeJS.ProcessEnv): ValenMcpRemote | null {
  const url = optionalUrl(env["VALEN_MCP_URL"], "VALEN_MCP_URL");
  const rawToken = env["VALEN_MCP_AUTH_TOKEN"];
  const authToken = rawToken === undefined || rawToken === "" ? null : rawToken;
  if (url !== null && authToken === null) {
    throw new WorkerConfigError("VALEN_MCP_URL is set without VALEN_MCP_AUTH_TOKEN: refusing remote MCP without credentials");
  }
  if (url === null && authToken !== null) {
    throw new WorkerConfigError(
      "VALEN_MCP_AUTH_TOKEN is set without VALEN_MCP_URL: refusing to silently fall back to local stdio"
    );
  }
  return url === null || authToken === null ? null : { url, authToken };
}

export function parseWorkerConfig(env: NodeJS.ProcessEnv = process.env): WorkerConfig {
  const rawInterval = env["VALEN_WORKER_INTERVAL_SECONDS"];
  let intervalSeconds = DEFAULT_INTERVAL_SECONDS;
  if (rawInterval !== undefined && rawInterval.trim() !== "") {
    const trimmed = rawInterval.trim();
    if (!/^\d+$/.test(trimmed)) {
      throw new WorkerConfigError("VALEN_WORKER_INTERVAL_SECONDS is not a number");
    }
    intervalSeconds = Number.parseInt(trimmed, 10);
    if (intervalSeconds < MIN_INTERVAL_SECONDS) {
      throw new WorkerConfigError(
        `VALEN_WORKER_INTERVAL_SECONDS must be at least ${MIN_INTERVAL_SECONDS} (rate-limit safety)`
      );
    }
  }

  const live = parseLiveFlag(env["VALEN_WORKER_LIVE"]);
  const runOnce = parseFlag(env["VALEN_WORKER_RUN_ONCE"]);
  const valenMcp = resolveValenMcpRemote(env);
  const backendUrl = optionalUrl(env["VALEN_BACKEND_URL"], "VALEN_BACKEND_URL");

  return {
    intervalSeconds,
    live,
    runOnce,
    valenMcp,
    backendUrl,
  };
}

/** Startup banner lines. Must never contain secrets (unit-tested). */
export function buildStartupLines(config: WorkerConfig): string[] {
  const mcp = config.valenMcp === null ? "local stdio" : `remote ${new URL(config.valenMcp.url).host}`;
  return [
    `[agent:worker] starting (interval=${config.intervalSeconds}s, live=${config.live}, runOnce=${config.runOnce}, mcp=${mcp}, backendProbe=${config.backendUrl === null ? "off" : "on"})`,
    config.live
      ? "[agent:worker] LIVE MODE (autonomous): eligible requests broadcast, open-loan guard enforced, identity verified below."
      : "[agent:worker] dry-run override: cycles assess and prepare only; nothing broadcasts.",
  ];
}

async function probeBackend(backendUrl: string, cycle: number): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), BACKEND_PROBE_TIMEOUT_MS);
  try {
    const response = await fetch(`${backendUrl.replace(/\/$/, "")}/health`, { signal: controller.signal });
    if (response.ok) {
      console.log(`[agent:worker] cycle ${cycle}: backend dependency ok (${backendUrl})`);
    } else {
      console.log(
        `[agent:worker] cycle ${cycle}: backend dependency degraded (HTTP ${response.status}) — continuing on MCP/RPC reads`
      );
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.log(
      `[agent:worker] cycle ${cycle}: backend dependency unreachable (${detail.slice(0, 160)}) — continuing on MCP/RPC reads`
    );
  } finally {
    clearTimeout(timer);
  }
}

async function runCycle(config: WorkerConfig, cycle: number): Promise<boolean> {
  const started = Date.now();
  console.log(`[agent:worker] cycle ${cycle} start (mode=${config.live ? "live" : "dry-run"})`);
  if (config.backendUrl !== null) {
    await probeBackend(config.backendUrl, cycle);
  }
  try {
    const summary = await runBorrowerWorkflow({
      live: config.live,
      requireNoOpenLoans: config.live,
      valenMcp: config.valenMcp ?? undefined,
    });
    const seconds = ((Date.now() - started) / 1000).toFixed(0);
    console.log(
      `[agent:worker] cycle ${cycle} ok in ${seconds}s: ` +
        `decision=${summary.decision.decision} broadcast=${summary.broadcast} ` +
        `tx=${summary.txHash ?? "none"} loan=${summary.loanId ?? "none"} ` +
        `ownerActions=${summary.ownerActions.length}`
    );
    return true;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.log(`[agent:worker] cycle ${cycle} FAILED: ${detail.slice(0, 500)}`);
    return false;
  }
}

async function main(): Promise<void> {
  let config: WorkerConfig;
  try {
    config = parseWorkerConfig();
  } catch (error) {
    console.error(`[agent:worker] refusing to start: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
  for (const line of buildStartupLines(config)) {
    console.log(line);
  }
  try {
    const account = loadBorrowerAccount();
    console.log(`[agent:worker] borrower identity verified: ${account.address} (agent 1 borrower)`);
  } catch (error) {
    console.error(`[agent:worker] refusing to start: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }

  let shuttingDown = false;
  let wakeSleep: (() => void) | null = null;
  let forceTimer: ReturnType<typeof setTimeout> | null = null;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[agent:worker] received ${signal}: no new cycles; draining in-flight work.`);
    wakeSleep?.();
    forceTimer = setTimeout(() => {
      console.log("[agent:worker] in-flight cycle exceeded shutdown grace; exiting now (next boot re-verifies chain state).");
      process.exit(0);
    }, SHUTDOWN_GRACE_MS);
    forceTimer.unref?.();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  let cycles = 0;
  let failed = false;
  while (!shuttingDown) {
    cycles += 1;
    let ok = false;
    try {
      ok = await runCycle(config, cycles);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      console.error(`[agent:worker] cycle ${cycles} crashed: ${detail.slice(0, 300)}`);
    }
    if (!ok) failed = true;
    if (config.runOnce || shuttingDown) break;
    console.log(`[agent:worker] cycle ${cycles} done; next in ${config.intervalSeconds}s`);
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        wakeSleep = null;
        resolve();
      }, config.intervalSeconds * 1000);
      wakeSleep = () => {
        clearTimeout(timer);
        wakeSleep = null;
        resolve();
      };
    });
  }
  if (forceTimer !== null) clearTimeout(forceTimer);
  if (config.runOnce) {
    console.log(`[agent:worker] run-once ${failed ? "FAILED" : "complete"} after ${cycles} cycle(s).`);
    process.exit(failed ? 1 : 0);
  }
  console.log(`[agent:worker] shutdown complete after ${cycles} cycle(s).`);
  process.exit(0);
}

process.on("unhandledRejection", (reason: unknown) => {
  const detail = reason instanceof Error ? reason.message : String(reason);
  console.error(`[agent:worker] fatal unhandled rejection: ${detail.slice(0, 300)}`);
  process.exit(1);
});
process.on("uncaughtException", (error: unknown) => {
  const detail = error instanceof Error ? error.message : String(error);
  console.error(`[agent:worker] fatal uncaught exception: ${detail.slice(0, 300)}`);
  process.exit(1);
});

const invokedDirectly = process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url;
if (invokedDirectly) {
  main().catch((error: unknown) => {
    const detail = error instanceof Error ? error.message : String(error);
    console.error(`[agent:worker] fatal: ${detail.slice(0, 300)}`);
    process.exit(1);
  });
}
