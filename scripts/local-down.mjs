// Valen local shutdown: stops ONLY processes recorded by local:up.
// Usage: npm run local:down   (from the repo root)
// Adopted (already-running) services are never touched: without a pid
// file recorded by local:up, a service is left alone and reported.
import { readFileSync } from "node:fs";
import {
  cmdlineMatches,
  ensureRundir,
  isAlive,
  pidFile,
  removePidFile,
  terminateGracefully,
} from "./local-lib.mjs";

const log = (msg) => console.log(`[local:down] ${msg}`);

// Expected argv markers proving a recorded PID is still our service.
const MARKERS = { frontend: "vite", backend: "dist/index.js" };

ensureRundir();

let stopped = 0;
for (const service of ["frontend", "backend"]) {
  let pid;
  try {
    pid = Number(readFileSync(pidFile(service), "utf8").trim());
  } catch {
    log(`${service}: no pid recorded — nothing to stop`);
    continue;
  }
  if (!Number.isInteger(pid) || pid <= 0) {
    log(`${service}: invalid pid file — clearing`);
    removePidFile(service);
    continue;
  }
  if (!isAlive(pid)) {
    log(`${service}: pid ${pid} already stopped — clearing record`);
    removePidFile(service);
    continue;
  }
  if (!cmdlineMatches(pid, MARKERS[service])) {
    log(`${service}: pid ${pid} is no longer ours (cmdline mismatch) — clearing record, not killing`);
    removePidFile(service);
    continue;
  }
  const result = await terminateGracefully(pid);
  removePidFile(service);
  log(`${service}: pid ${pid} ${result}`);
  if (result === "stopped" || result === "killed" || result === "already-stopped") stopped += 1;
}

console.log(stopped > 0 ? `Valen local stack DOWN (${stopped} service(s) stopped)` : "Valen local stack DOWN (nothing was running under local:up)");
