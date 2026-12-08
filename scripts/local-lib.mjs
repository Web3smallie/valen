// Shared helpers for Valen local orchestration (local-up / local-down).
// Zero dependencies: plain Node 20+ stdlib only.
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";

export const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
export const BACKEND_DIR = join(ROOT, "backend");
export const FRONTEND_DIR = join(ROOT, "frontend");
export const BACKEND_PORT = 3000;
export const FRONTEND_PORT = 5173;
export const RUNDIR = join(tmpdir(), "valen-local");

export function ensureRundir() {
  mkdirSync(RUNDIR, { recursive: true });
}

/** Localhost must bypass any ambient HTTP(S)_PROXY (sandbox or corporate). */
export function ensureLocalhostBypass() {
  for (const name of ["no_proxy", "NO_PROXY"]) {
    const current = process.env[name] ?? "";
    const parts = current.split(",").map((s) => s.trim()).filter(Boolean);
    for (const host of ["localhost", "127.0.0.1"]) {
      if (!parts.includes(host)) parts.push(host);
    }
    process.env[name] = parts.join(",");
  }
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function fetchText(url, timeoutMs = 8000) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  return { status: res.status, text };
}

export async function fetchJson(url, timeoutMs = 8000) {
  const { status, text } = await fetchText(url, timeoutMs);
  return { status, json: JSON.parse(text) };
}

export function readLastLines(path, maxLines = 30) {
  try {
    const lines = readFileSync(path, "utf8").split("\n");
    return lines.slice(-maxLines).join("\n");
  } catch {
    return "(log unreadable)";
  }
}

export function pidFile(service) {
  return join(RUNDIR, `${service}.pid`);
}

export function logFile(service) {
  return join(RUNDIR, `${service}.log`);
}

/** True for zombies (dead but unreaped): Linux-only, false elsewhere. */
function isZombie(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const afterComm = stat.slice(stat.lastIndexOf(")") + 2);
    return afterComm.split(" ")[0] === "Z";
  } catch {
    return false;
  }
}

/**
 * True when the process command line contains the expected marker.
 * Guards local:down against PID reuse: a stale pid file must never
 * kill an unrelated process. Unverifiable platforms return true.
 */
export function cmdlineMatches(pid, marker) {
  try {
    const cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8");
    // Empty cmdline + ESRCH-style absence both mean "no such process".
    if (cmdline.length === 0) return isAlive(pid);
    return cmdline.includes(marker);
  } catch {
    return true;
  }
}

export function isAlive(pid) {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  // A zombie answers kill(pid, 0) but is already dead: never "still-alive".
  return !isZombie(pid);
}

/** SIGTERM, wait, SIGKILL fallback. Only ever called on recorded PIDs. */
export async function terminateGracefully(pid, waitMs = 10000) {
  if (!isAlive(pid)) return "already-stopped";
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return "already-stopped";
  }
  const started = Date.now();
  while (Date.now() - started < waitMs) {
    if (!isAlive(pid)) return "stopped";
    await sleep(250);
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    return "stopped";
  }
  return isAlive(pid) ? "still-alive" : "killed";
}

export function removePidFile(service) {
  try {
    rmSync(pidFile(service), { force: true });
  } catch {
    // ignore
  }
}
