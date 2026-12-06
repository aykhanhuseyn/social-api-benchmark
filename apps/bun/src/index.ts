/**
 * Primary process. Bun runs JavaScript on one thread, so we start N worker processes that all
 * listen on the same port with SO_REUSEPORT (the kernel spreads connections). The primary does
 * no request work: it validates config, spawns workers, forwards SIGTERM/SIGINT, and replaces a
 * worker that crashes after startup. A worker that fails during startup stops the container.
 *
 * N = $WORKERS, else the cgroup CPU quota (cpu.max), else navigator.hardwareConcurrency.
 * Each worker gets floor(DB_POOL_MAX / N) DB connections, so the total stays <= DB_POOL_MAX
 * (a crashed worker's connections are gone before its replacement opens new ones).
 */
import { readFileSync } from "node:fs";
import { config } from "./config.ts";

function cgroupCpus(): number | null {
  try {
    const [quota, period] = readFileSync("/sys/fs/cgroup/cpu.max", "utf8").trim().split(/\s+/);
    if (quota === undefined || period === undefined || quota === "max") return null;
    const n = Math.floor(Number(quota) / Number(period));
    return Number.isFinite(n) && n >= 1 ? n : null;
  } catch {
    return null;
  }
}

const envWorkers = Number(process.env.WORKERS);
const workers = Math.max(
  1,
  Math.min(config.dbPoolMax, Number.isInteger(envWorkers) && envWorkers > 0 ? envWorkers : (cgroupCpus() ?? navigator.hardwareConcurrency)),
);
const poolPerWorker = Math.max(1, Math.floor(config.dbPoolMax / workers));

/** Startup (dependency retries) takes at most 60 s; a worker that exits before this failed to start. */
const STARTUP_WINDOW_MS = 70_000;

const children: Bun.Subprocess[] = [];
let shuttingDown = false;

function spawnWorker(i: number): void {
  const startedAt = Date.now();
  const child = Bun.spawn([process.execPath, `${import.meta.dir}/server.ts`], {
    env: { ...process.env, WORKER_ID: String(i), WORKER_POOL_MAX: String(poolPerWorker) },
    stdio: ["ignore", "inherit", "inherit"],
  });
  children[i] = child;
  void child.exited.then((code) => {
    if (shuttingDown) return;
    if (Date.now() - startedAt < STARTUP_WINDOW_MS) {
      console.error(`worker ${i} exited with code ${code} during startup; stopping all workers`);
      stop("SIGTERM", 1);
      return;
    }
    console.error(`worker ${i} exited with code ${code}; starting a replacement`);
    spawnWorker(i);
  });
}

for (let i = 0; i < workers; i++) spawnWorker(i);
console.error(`social-bun: ${workers} workers, ${poolPerWorker} DB connections each, port ${config.port}`);

function stop(signal: NodeJS.Signals, exitCode: number): void {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const c of children) if (c.exitCode === null) c.kill(signal);
  const force = setTimeout(() => {
    for (const c of children) if (c.exitCode === null) c.kill("SIGKILL");
    process.exit(exitCode);
  }, 8_000);
  void Promise.all(children.map((c) => c.exited)).then(() => {
    clearTimeout(force);
    process.exit(exitCode);
  });
}

process.on("SIGTERM", () => stop("SIGTERM", 0));
process.on("SIGINT", () => stop("SIGINT", 0));
