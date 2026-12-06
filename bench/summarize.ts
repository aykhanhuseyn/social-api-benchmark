#!/usr/bin/env bun
/**
 * Collect results/<lang>/<workload>/limit.json → results/summary.json + results/summary.md
 *   bun bench/summarize.ts [resultsDir]      (default: <repo>/results)
 */
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

const ROOT = dirname(import.meta.dir);
const arg = process.argv[2];
const RES = arg ? (isAbsolute(arg) ? arg : resolve(process.cwd(), arg)) : join(ROOT, "results");
const WORKLOADS = ["mixed", "cached", "cpu"];
const isDir = (p: string) => existsSync(p) && statSync(p).isDirectory();

type Row = Record<string, any>;
const rows: Row[] = [];
for (const lang of isDir(RES) ? readdirSync(RES).sort() : []) {
  if (lang.startsWith("_") || !isDir(join(RES, lang))) continue;
  for (const wl of readdirSync(join(RES, lang)).sort()) {
    const f = join(RES, lang, wl, "limit.json");
    if (!existsSync(f)) continue;
    try {
      rows.push(JSON.parse(readFileSync(f, "utf8")));
    } catch (e) {
      console.error(`skip ${f}: ${(e as Error).message}`);
    }
  }
}

const fmt = (v: any, d = 1) => (v === null || v === undefined || Number.isNaN(v) ? "–" : typeof v === "number" ? v.toFixed(d) : String(v));
const mb = (b: any) => (typeof b === "number" && b > 0 ? `${(b / 1048576).toFixed(0)} MB` : "–");
const pct = (v: any) => (typeof v === "number" ? `${(v * 100).toFixed(2)}%` : "–");

// per-language static facts (taken from the first workload that has them)
const langs: Record<string, Row> = {};
for (const r of rows) {
  const l = (langs[r.lang] ??= { lang: r.lang });
  l.image_bytes ??= r.image_bytes ?? null;
  l.startup_ms ??= r.startup_ms ?? null;
  l.idle_mem_mib ??= r.idle_mem_mib ?? null;
  (l.workloads ??= {})[r.workload] = {
    max_rps: r.max_rps,
    confirmed: r.confirmed,
    achieved_rps: r.achieved_rps,
    p50: r.latency_ms?.p50 ?? null,
    p95: r.latency_ms?.p95 ?? null,
    p99: r.latency_ms?.p99 ?? null,
    error_rate: r.error_rate,
    app_cpu_avg_pct: r.app_cpu_avg_pct,
    app_cpu_max_pct: r.app_cpu_max_pct,
    app_mem_avg_mib: r.app_mem_avg_mib,
    app_mem_max_mib: r.app_mem_max_mib,
    postgres_cpu_avg_pct: r.postgres_cpu_avg_pct,
    startup_ms: r.startup_ms,
    idle_mem_mib: r.idle_mem_mib,
  };
}

const summary = { generated_at: new Date().toISOString(), results_dir: RES, languages: langs, rows: rows.map(({ steps, resources, meta, endpoints, ...r }) => r) };
writeFileSync(join(RES, "summary.json"), JSON.stringify(summary, null, 2));

const md: string[] = [];
md.push(`# Benchmark summary`, ``, `Generated ${summary.generated_at}. Max RPS = highest confirmed constant arrival rate with p95 < 500 ms, p99 < 1 s, errors < 1 %, dropped < 1 %.`, ``);
for (const wl of WORKLOADS) {
  const rs = rows.filter((r) => r.workload === wl).sort((a, b) => (b.max_rps ?? 0) - (a.max_rps ?? 0));
  if (!rs.length) continue;
  md.push(`## ${wl}`, ``);
  md.push(`| lang | max RPS | achieved | p50 ms | p95 ms | p99 ms | errors | app CPU avg / max % | app mem avg / max MiB | postgres CPU avg % | image | startup ms | idle mem MiB |`);
  md.push(`|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|`);
  for (const r of rs) {
    md.push(
      `| ${r.lang} | ${r.max_rps ?? 0}${r.confirmed ? "" : " (unconfirmed)"} | ${fmt(r.achieved_rps, 0)} | ${fmt(r.latency_ms?.p50)} | ${fmt(r.latency_ms?.p95)} | ${fmt(r.latency_ms?.p99)} | ${pct(r.error_rate)} | ${fmt(r.app_cpu_avg_pct, 0)} / ${fmt(r.app_cpu_max_pct, 0)} | ${fmt(r.app_mem_avg_mib, 0)} / ${fmt(r.app_mem_max_mib, 0)} | ${fmt(r.postgres_cpu_avg_pct, 0)} | ${mb(r.image_bytes)} | ${fmt(r.startup_ms, 0)} | ${fmt(r.idle_mem_mib, 0)} |`,
    );
  }
  // per-endpoint p95 at the max rate
  const names = [...new Set(rs.flatMap((r) => Object.keys(r.endpoints ?? {})))].sort();
  if (names.length) {
    md.push(``, `<details><summary>${wl}: per-endpoint p95 (ms) at max RPS</summary>`, ``);
    md.push(`| endpoint | ${rs.map((r) => r.lang).join(" | ")} |`);
    md.push(`|---|${rs.map(() => "---:").join("|")}|`);
    for (const n of names) md.push(`| ${n} | ${rs.map((r) => fmt(r.endpoints?.[n]?.p95)).join(" | ")} |`);
    md.push(``, `</details>`);
  }
  md.push(``);
}
md.push(`App CPU % is docker stats (200 % = both vCPUs). If postgres CPU is near its 300 % limit while the app is below 200 %, the database was the bottleneck.`);
writeFileSync(join(RES, "summary.md"), md.join("\n") + "\n");
console.log(`summary: ${rows.length} results → ${join(RES, "summary.md")}`);
