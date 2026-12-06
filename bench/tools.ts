#!/usr/bin/env bun
/**
 * Helpers for bench/run.sh.
 *   bun bench/tools.ts fixtures                      create bench/fixtures/photo.jpg (800×600 JPEG ≈ 100 KB)
 *   bun bench/tools.ts verdict <step.json>           print one line; exit 0 = PASS, 1 = FAIL
 *   bun bench/tools.ts finalize <dir> <lang> <workload> <best_rate> <confirmed 0|1> <confirm_seconds>
 *                                                    write <dir>/limit.json
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const BENCH = import.meta.dir;
const ROOT = dirname(BENCH);
const [cmd, ...args] = process.argv.slice(2);

function readJson(p: string): any {
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return null;
  }
}

/** "123.4MiB / 1GiB" → 123.4 (MiB) */
export function parseMem(s: string | undefined): number | null {
  if (!s) return null;
  const m = s.trim().split("/")[0].trim().match(/^([\d.]+)\s*([KMGT]?i?B)$/i);
  if (!m) return null;
  const n = parseFloat(m[1]);
  const u = m[2].toLowerCase();
  const f: Record<string, number> = {
    b: 1 / 1048576, kib: 1 / 1024, kb: 1000 / 1048576, mib: 1, mb: 1e6 / 1048576,
    gib: 1024, gb: 1e9 / 1048576, tib: 1048576, tb: 1e12 / 1048576,
  };
  return f[u] !== undefined ? Math.round(n * f[u] * 10) / 10 : null;
}

type Agg = { avg: number | null; max: number | null; samples: number };
function agg(xs: number[]): Agg {
  if (!xs.length) return { avg: null, max: null, samples: 0 };
  return {
    avg: Math.round((xs.reduce((s, x) => s + x, 0) / xs.length) * 10) / 10,
    max: Math.round(Math.max(...xs) * 10) / 10,
    samples: xs.length,
  };
}

/** docker stats CSV (ts,container,cpu_pct,mem_usage,mem_pct) → per role cpu/mem aggregates */
export function statsFromCsv(path: string) {
  const roles: Record<string, { cpu: number[]; mem: number[] }> = {};
  if (!existsSync(path)) return {};
  const lines = readFileSync(path, "utf8").split("\n").slice(1);
  for (const line of lines) {
    const [ts, name, cpu, memUsage] = line.split(",");
    if (!ts || !name) continue;
    const role = /app-/.test(name) ? "app" : /postgres/.test(name) ? "postgres" : /nginx/.test(name) ? "nginx" : /k6/.test(name) ? "k6" : name;
    roles[role] ??= { cpu: [], mem: [] };
    const c = parseFloat(String(cpu).replace("%", ""));
    if (Number.isFinite(c)) roles[role].cpu.push(c);
    const m = parseMem(memUsage);
    if (m !== null) roles[role].mem.push(m);
  }
  const out: Record<string, { cpu_pct: Agg; mem_mib: Agg }> = {};
  for (const [r, v] of Object.entries(roles)) out[r] = { cpu_pct: agg(v.cpu), mem_mib: agg(v.mem) };
  return out;
}

async function fixtures() {
  const dir = join(BENCH, "fixtures");
  const out = join(dir, "photo.jpg");
  if (existsSync(out) && !process.env.FORCE) {
    console.log(`exists: ${out} (${statSync(out).size} bytes)`);
    return;
  }
  mkdirSync(dir, { recursive: true });
  const require = createRequire(join(ROOT, "tests", "package.json"));
  const sharp = require("sharp");
  const W = 800, H = 600;
  const raw = Buffer.alloc(W * H * 3);
  let seed = 12345;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 3;
      const n = (rnd() - 0.5) * 40;
      raw[i] = Math.max(0, Math.min(255, 128 + 100 * Math.sin(x / 37) + n));
      raw[i + 1] = Math.max(0, Math.min(255, 128 + 100 * Math.cos(y / 23) + n));
      raw[i + 2] = Math.max(0, Math.min(255, (x + y) / 5.5 + n));
    }
  // pick the JPEG quality whose size is closest to 100 KB
  let best: Buffer | null = null;
  for (let q = 30; q <= 95; q += 5) {
    const b: Buffer = await sharp(raw, { raw: { width: W, height: H, channels: 3 } }).jpeg({ quality: q }).toBuffer();
    if (!best || Math.abs(b.length - 100_000) < Math.abs(best.length - 100_000)) best = b;
  }
  writeFileSync(out, best!);
  console.log(`wrote ${out} (${best!.length} bytes, 800x600)`);
}

function verdict(path: string) {
  const s = readJson(path);
  if (!s) {
    console.log(`FAIL no summary at ${path} (k6 crashed? see the .log next to it)`);
    process.exit(1);
  }
  const l = s.latency_ms ?? {};
  const line = `rate=${s.rate}/s achieved=${s.achieved_rps}/s p50=${l.p50} p95=${l.p95} p99=${l.p99} ms errors=${(s.error_rate * 100).toFixed(3)}% dropped=${s.dropped_iterations}/${s.planned_iterations}`;
  console.log(`${s.pass ? "PASS" : "FAIL"} ${line}${s.reasons?.length ? " — " + s.reasons.join("; ") : ""}`);
  process.exit(s.pass ? 0 : 1);
}

function finalize(dir: string, lang: string, workload: string, bestRate: number, confirmed: boolean, confirmSecs: number) {
  const meta = readJson(join(dir, "meta.json")) ?? {};
  const files = readdirSync(dir).filter((f) => /^(warmup|step|confirm)-.*\.json$/.test(f));
  const steps = files
    .map((f) => ({ f, s: readJson(join(dir, f)), t: statSync(join(dir, f)).mtimeMs }))
    .filter((x) => x.s)
    .sort((a, b) => a.t - b.t)
    .map(({ f, s }) => ({
      file: f,
      phase: f.split("-")[0],
      rate: s.rate,
      duration_s: s.duration_s,
      pass: s.pass,
      achieved_rps: s.achieved_rps,
      p50: s.latency_ms?.p50,
      p95: s.latency_ms?.p95,
      p99: s.latency_ms?.p99,
      error_rate: s.error_rate,
      dropped_iterations: s.dropped_iterations,
      reasons: s.reasons,
    }));
  const base = `confirm-${bestRate}rps-${confirmSecs}s`;
  const c = confirmed ? readJson(join(dir, `${base}.json`)) : null;
  const st = confirmed ? statsFromCsv(join(dir, `${base}.stats.csv`)) : {};
  const limit = {
    lang,
    workload,
    max_rps: confirmed ? bestRate : 0,
    confirmed,
    confirm_seconds: confirmSecs,
    achieved_rps: c?.achieved_rps ?? null,
    latency_ms: c?.latency_ms ?? null,
    error_rate: c?.error_rate ?? null,
    dropped_iterations: c?.dropped_iterations ?? null,
    requests: c?.requests ?? null,
    endpoints: c?.endpoints ?? null,
    resources: st,
    app_cpu_avg_pct: st.app?.cpu_pct.avg ?? null,
    app_cpu_max_pct: st.app?.cpu_pct.max ?? null,
    app_mem_avg_mib: st.app?.mem_mib.avg ?? null,
    app_mem_max_mib: st.app?.mem_mib.max ?? null,
    postgres_cpu_avg_pct: st.postgres?.cpu_pct.avg ?? null,
    postgres_cpu_max_pct: st.postgres?.cpu_pct.max ?? null,
    image_bytes: meta.image_bytes ?? null,
    startup_ms: meta.startup_ms ?? null,
    idle_mem_mib: parseMem(meta.idle_mem) ?? null,
    meta,
    steps,
    finished_at: new Date().toISOString(),
  };
  writeFileSync(join(dir, "limit.json"), JSON.stringify(limit, null, 2));
  console.log(`limit.json: ${lang}/${workload} max_rps=${limit.max_rps} confirmed=${confirmed} p95=${limit.latency_ms?.p95 ?? "-"} app_cpu_avg=${limit.app_cpu_avg_pct ?? "-"}%`);
}

if (import.meta.main) {
  switch (cmd) {
    case "fixtures":
      await fixtures();
      break;
    case "verdict":
      verdict(args[0]);
      break;
    case "finalize":
      finalize(args[0], args[1], args[2], Number(args[3]), args[4] === "1", Number(args[5]));
      break;
    default:
      console.error("usage: bun bench/tools.ts fixtures | verdict <step.json> | finalize <dir> <lang> <workload> <best_rate> <0|1> <confirm_seconds>");
      process.exit(2);
  }
}
