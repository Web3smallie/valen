// Valen local startup: backend (:3000) then frontend (:5173), verified.
// Usage: npm run local:up [-- --with-agent]   (from the repo root)
// --with-agent also runs the borrower workflow once in dry-run mode
// (read-only + prepare, stops at the signing gate; never broadcasts).
// Exits 0 only when both services are up AND verified; on failure it
// stops what it started and prints log tails. Safe to re-run: healthy
// services it did not start are adopted (never double-started, and
// local:down will not stop adopted services).
import { spawn, spawnSync } from "node:child_process";
import { existsSync, openSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  BACKEND_DIR,
  BACKEND_PORT,
  FRONTEND_DIR,
  FRONTEND_PORT,
  ROOT,
  ensureLocalhostBypass,
  ensureRundir,
  fetchJson,
  fetchText,
  isAlive,
  logFile,
  pidFile,
  readLastLines,
  removePidFile,
  sleep,
  terminateGracefully,
} from "./local-lib.mjs";

const log = (msg) => console.log(`[local:up] ${msg}`);
const fail = (msg) => {
  console.error(`[local:up] FATAL: ${msg}`);
  process.exit(1);
};

ensureLocalhostBypass();
ensureRundir();

// ── 1. Node version ───────────────────────────────────────────────
{
  const major = Number(process.versions.node.split(".")[0]);
  if (!Number.isInteger(major) || major < 20) {
    fail(`Node 20+ required, running ${process.versions.node}. Fix nvm default first.`);
  }
  log(`node ${process.versions.node} OK`);
}

function npmInvocation() {
  // Robust under `npm run` (npm_execpath) and direct `node scripts/...` (PATH npm).
  if (process.env.npm_execpath) return { cmd: process.execPath, args: [process.env.npm_execpath] };
  return { cmd: "npm", args: [] };
}

// ── 2. Backend build if stale ─────────────────────────────────────
{
  const entry = join(BACKEND_DIR, "dist", "index.js");
  let stale = !existsSync(entry);
  if (!stale) {
    const builtAt = statSync(entry).mtimeMs;
    const walk = (dir) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (e.name === "node_modules" || e.name === "dist") continue;
        const full = join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else if (full.endsWith(".ts") && statSync(full).mtimeMs > builtAt) stale = true;
      }
    };
    walk(join(BACKEND_DIR, "src"));
  }
  if (stale) {
    log("backend dist stale or missing — building...");
    const npm = npmInvocation();
    const r = spawnSync(npm.cmd, [...npm.args, "run", "build", "--prefix", BACKEND_DIR], { stdio: "inherit" });
    if (r.status !== 0) fail("backend build failed");
  } else {
    log("backend dist fresh — skipping build");
  }
  if (!existsSync(join(BACKEND_DIR, "node_modules"))) fail("backend/node_modules missing — run npm install --prefix backend first");
  if (!existsSync(join(FRONTEND_DIR, "node_modules"))) fail("frontend/node_modules missing — run npm install --prefix frontend first");
}

const owned = []; // services started by THIS run (for failure cleanup)

async function cleanupOwned() {
  for (const service of owned.reverse()) {
    try {
      const pid = Number(readPid(service));
      if (Number.isInteger(pid)) await terminateGracefully(pid);
    } catch {
      // ignore
    }
    removePidFile(service);
  }
}

function readPid(service) {
  return readFileSync(pidFile(service), "utf8").trim();
}

const procs = {};

function spawnDetached(service, cmd, args, cwd) {
  // Truncate: each run owns fresh logs, so failure output never mixes runs.
  const out = openSync(logFile(service), "w");
  const child = spawn(cmd, args, { cwd, detached: true, stdio: ["ignore", out, out], env: process.env });
  child.unref();
  if (child.pid === undefined) fail(`failed to spawn ${service}`);
  writeFileSync(pidFile(service), String(child.pid));
  if (!owned.includes(service)) owned.push(service);
  procs[service] = child;
  log(`${service} spawned (pid ${child.pid}, log ${logFile(service)})`);
  return child;
}

async function waitFor(label, check, timeoutMs) {
  const started = Date.now();
  let last = "no attempt yet";
  while (Date.now() - started < timeoutMs) {
    try {
      const ok = await check();
      if (ok === true) return;
      last = typeof ok === "string" ? ok : "not ready";
    } catch (error) {
      last = error instanceof Error ? `${error.name}: ${error.message.slice(0, 120)}` : String(error);
    }
    await sleep(2000);
  }
  throw new Error(`${label} not ready after ${timeoutMs / 1000}s (last: ${last})`);
}

process.on("SIGINT", async () => {
  await cleanupOwned();
  process.exit(1);
});

// ── 3. Backend ────────────────────────────────────────────────────
const backendHealth = `http://localhost:${BACKEND_PORT}/health`;
let backendAdopted = false;
try {
  const { status, json } = await fetchJson(backendHealth, 5000);
  if (status === 200 && json.service === "valen-backend" && json.status === "ok") {
    backendAdopted = true;
    log(`backend already healthy on :${BACKEND_PORT} — adopted (local:down will not stop it)`);
  } else {
    fail(`port ${BACKEND_PORT} busy with an unknown service (HTTP ${status})`);
  }
} catch (error) {
  if (error instanceof Error && !/fetch failed|ECONNREFUSED|timeout/i.test(`${error.name} ${error.message}`)) {
    fail(`port ${BACKEND_PORT} probe failed unexpectedly: ${error.message}`);
  }
  spawnDetached("backend", process.execPath, ["--experimental-vm-modules", "dist/index.js"], BACKEND_DIR);
}
if (!backendAdopted) {
  // Backend boot performs live RPC validation with no retry of its own;
  // a boot-time network blip exits the process, so respawn a few times.
  const MAX_BOOTS = 3;
  let boots = 1;
  await waitFor("backend /health", async () => {
    const child = procs.backend;
    if (child && child.exitCode !== null) {
      if (boots >= MAX_BOOTS) {
        return `backend exited during boot (code ${child.exitCode}); see ${logFile("backend")}`;
      }
      boots += 1;
      // Pause before respawning: a boot failure under rate limiting must
      // not turn into a tight restart loop that worsens the storm.
      log(`backend exited during boot — respawning in 20s (attempt ${boots}/${MAX_BOOTS})`);
      await sleep(20000);
      spawnDetached("backend", process.execPath, ["--experimental-vm-modules", "dist/index.js"], BACKEND_DIR);
      return "respawned; waiting";
    }
    const { status, json } = await fetchJson(backendHealth);
    return status === 200 && json.service === "valen-backend" && json.status === "ok"
      ? true
      : `HTTP ${status}`;
  }, 150000).catch(async (error) => {
    console.error(readLastLines(logFile("backend")));
    await cleanupOwned();
    fail(error instanceof Error ? error.message : String(error));
  });
}
// Live data checks (prove Arc RPC + deployment wiring, not just the listener).
// Idempotent GETs: retried across transient RPC flakes before failing.
async function checkJson(label, url, validate, timeoutMs = 45000) {
  let last = "no attempt yet";
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const { status, json } = await fetchJson(url, timeoutMs);
      const verdict = validate(status, json);
      if (verdict === true) return json;
      last = typeof verdict === "string" ? verdict : `unexpected body: ${JSON.stringify(json).slice(0, 160)}`;
    } catch (error) {
      last = error instanceof Error ? `${error.name}: ${error.message.slice(0, 120)}` : String(error);
    }
    if (attempt < 3) await sleep(3000);
  }
  await cleanupOwned();
  fail(`${label} check failed after 3 attempts (last: ${last})`);
}
{
  const pool = await checkJson("backend /pool", `http://localhost:${BACKEND_PORT}/pool`, (status, json) =>
    status === 200 && typeof json.totalDeployed === "string" ? true : `HTTP ${status}`
  );
  log(`backend /pool OK (deployed ${pool.totalDeployedFormatted}, active loans ${pool.activeLoanCount})`);
  await checkJson("backend /agents/1/credit", `http://localhost:${BACKEND_PORT}/agents/1/credit`, (status, json) =>
    status === 200 && typeof json === "object" && json !== null ? true : `HTTP ${status}`
  );
  log("backend /agents/1/credit OK (live chain read)");
}

// ── 4. Frontend ───────────────────────────────────────────────────
const frontendRoot = `http://localhost:${FRONTEND_PORT}/`;
let frontendAdopted = false;
try {
  const { status, text } = await fetchText(frontendRoot, 5000);
  if (status === 200 && text.includes('<div id="root"')) {
    frontendAdopted = true;
    log(`frontend already healthy on :${FRONTEND_PORT} — adopted (local:down will not stop it)`);
  } else {
    fail(`port ${FRONTEND_PORT} busy with an unknown service (HTTP ${status})`);
  }
} catch (error) {
  if (error instanceof Error && !/fetch failed|ECONNREFUSED|timeout/i.test(`${error.name} ${error.message}`)) {
    fail(`port ${FRONTEND_PORT} probe failed unexpectedly: ${error.message}`);
  }
  // Spawn vite directly (not via `npm run`): the recorded PID is the
  // server itself, so local:down terminates it reliably.
  const viteBin = join(FRONTEND_DIR, "node_modules", ".bin", "vite");
  if (!existsSync(viteBin)) fail("vite binary missing — run npm install --prefix frontend first");
  spawnDetached("frontend", process.execPath, [viteBin], FRONTEND_DIR);
}
if (!frontendAdopted) {
  await waitFor("frontend /", async () => {
    const { status, text } = await fetchText(frontendRoot);
    return status === 200 && text.includes('<div id="root"') ? true : `HTTP ${status}`;
  }, 150000).catch(async (error) => {
    console.error(readLastLines(logFile("frontend")));
    await cleanupOwned();
    fail(error instanceof Error ? error.message : String(error));
  });
}
// Proxy proof: frontend origin serving live backend data.
{
  await checkJson(
    "frontend /api/health",
    `http://localhost:${FRONTEND_PORT}/api/health`,
    (status, json) => (status === 200 && json.service === "valen-backend" ? true : `HTTP ${status}`),
    15000
  );
  await checkJson(
    "frontend /api/pool",
    `http://localhost:${FRONTEND_PORT}/api/pool`,
    (status, json) => (status === 200 && typeof json.totalDeployed === "string" ? true : `HTTP ${status}`)
  );
  log("frontend /api proxy OK (serves live backend data)");
}

// ── 5. Optional agent dry-run ───────────────────────────────────────
// Finite read-only workflow run (prepare + approval gate, never live).
// Informational only: an agent failure never fails the stack launch.
if (process.argv.includes("--with-agent")) {
  console.log("");
  log("running borrower-agent workflow (dry-run)...");
  const agent = spawnSync(
    process.execPath,
    [join(BACKEND_DIR, "dist", "agent", "cli.js"), "workflow"],
    { cwd: BACKEND_DIR, stdio: "inherit", env: process.env }
  );
  if (agent.status === 0) {
    log("agent dry-run completed (see approval gate above)");
  } else {
    log(`agent dry-run exited ${agent.status ?? "unknown"} — stack itself is UP; see log above`);
  }
}

// ── 6. Report ─────────────────────────────────────────────────────
console.log("");
console.log("Valen local stack UP");
console.log(`  backend:  http://localhost:${BACKEND_PORT}  (health, pool, agents verified)${backendAdopted ? " [adopted]" : ""}`);
console.log(`  frontend: http://localhost:${FRONTEND_PORT}  (page + /api proxy verified)${frontendAdopted ? " [adopted]" : ""}`);
console.log(`  logs:     ${logFile("backend")}, ${logFile("frontend")}`);
// Mirror the entrypoint: wrapper-launched runs may have a dead npm,
// so point them back at the wrapper instead of `npm run`.
console.log(process.env.npm_execpath ? "Stop with: npm run local:down" : "Stop with: ./scripts/local-down.sh");
