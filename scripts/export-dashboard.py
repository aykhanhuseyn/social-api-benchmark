#!/usr/bin/env python3
"""Turn results/ into flat CSV files for the report dashboard -> results/dashboard/*.csv

limits.csv  one row per (lang, workload): confirmed max rate, latency at that rate, resources, limiter
steps.csv   every limit-search step and confirm hold (offered rate, achieved, p95, p99, errors, pass)
apps.csv    one row per lang: stack, image size, startup, idle memory
"""
import csv, glob, json, os, re, sys

ROOT = os.path.join(os.path.dirname(__file__), "..")
RES = os.path.join(ROOT, "results")
OUT = os.path.join(RES, "dashboard")
os.makedirs(OUT, exist_ok=True)

LANGS = ["bun", "go", "rust", "java", "csharp"]
NAMES = {"bun": "Bun", "go": "Go", "rust": "Rust", "java": "Java", "csharp": "C#"}
STACK = {
    "bun": "Bun 1.4 · Bun.serve ×2 workers · Bun.sql · sharp · pdfkit",
    "go": "Go 1.25 · net/http · pgx · x/image · fpdf",
    "rust": "Rust 1.97 · axum/hyper · tokio-postgres · image + fast_image_resize · pdf-writer",
    "java": "Java 25 · Spring Boot 3.5 MVC + virtual threads · JDBC/Hikari · ImageIO · PDFBox",
    "csharp": ".NET 10 · ASP.NET Core Minimal API · Npgsql · SkiaSharp · PdfPig",
}
# (workload id, results subdir, workload dir name, label)
WORKLOADS = [
    ("mixed", "", "mixed", "Mixed social traffic (via nginx)"),
    ("cached", "", "cached", "Cached reads (via nginx)"),
    ("cached_direct", "direct", "cached", "Cached reads (direct to app)"),
    ("render", "", "render", "Render: PNG + PDF (no storage)"),
    ("cpu", "", "cpu", "CPU + uploads (with MinIO)"),
]


def res(r, key, metric="cpu_pct", stat="avg"):
    v = ((r.get("resources") or {}).get(key) or {}).get(metric) or {}
    return v.get(stat)


def limiter(wl, app_cpu, pg_cpu, nginx_cpu):
    # mixed: Postgres averages 170-245 % at the confirmed rate and is pinned at 300 % in the failing steps
    if pg_cpu is not None and (pg_cpu >= 240 or (wl == "mixed" and pg_cpu >= 160)):
        return "Postgres CPU (3 cores)"
    if app_cpu is not None and app_cpu >= 165:
        return "App CPU (2 vCPU)"
    if wl == "cpu":
        return "Upload latency (storage)"
    if wl == "cached":
        return "Shared load path (k6 + host), app had CPU left"
    return "Latency before CPU limit"


limits, steps, apps = [], [], []
for lang in LANGS:
    for wid, sub, wdir, label in WORKLOADS:
        d = os.path.join(RES, sub, lang, wdir) if sub else os.path.join(RES, lang, wdir)
        lf = os.path.join(d, "limit.json")
        if os.path.exists(lf):
            r = json.load(open(lf))
            lat = r.get("latency_ms") or {}
            app_cpu, pg_cpu, ng_cpu = res(r, "app"), res(r, "postgres"), res(r, "nginx")
            limits.append({
                "lang": NAMES[lang], "workload": wid, "workload_label": label,
                "max_rps": r.get("max_rps") if r.get("confirmed") else None,
                "confirmed": bool(r.get("confirmed")),
                "achieved_rps": r.get("achieved_rps"),
                "p50_ms": lat.get("p50"), "p95_ms": lat.get("p95"), "p99_ms": lat.get("p99"),
                "error_pct": round((r.get("error_rate") or 0) * 100, 3),
                "app_cpu_pct": app_cpu, "app_mem_max_mib": res(r, "app", "mem_mib", "max"),
                "pg_cpu_pct": pg_cpu, "nginx_cpu_pct": ng_cpu, "k6_cpu_pct": res(r, "k6"),
                "limited_by": limiter(wdir, app_cpu, pg_cpu, ng_cpu) if r.get("confirmed") else "not confirmed",
            })
        tsv = os.path.join(d, "steps.tsv")
        if os.path.exists(tsv):
            for line in open(tsv):
                parts = line.rstrip("\n").split("\t")
                if len(parts) < 4:
                    continue
                phase, rate, secs, text = parts[0], parts[1], parts[2], parts[3]
                g = lambda k: (re.search(k + r"=([0-9.]+)", text) or [None, None])[1]
                steps.append({
                    "lang": NAMES[lang], "workload": wid, "phase": phase, "offered_rps": int(rate),
                    "seconds": int(secs), "pass": text.startswith("PASS"),
                    "achieved_rps": g("achieved"), "p95_ms": g("p95"), "p99_ms": g("p99"),
                    "error_pct": (re.search(r"errors=([0-9.]+)%", text) or [None, None])[1],
                })
    meta = None
    for wdir in ("mixed", "cached", "render", "cpu"):
        mf = os.path.join(RES, lang, wdir, "meta.json")
        if os.path.exists(mf):
            meta = json.load(open(mf))
            break
    idle = None
    if meta and meta.get("idle_mem"):
        m = re.match(r"([0-9.]+)\s*([KMG]i?B)", meta["idle_mem"])
        if m:
            idle = float(m.group(1)) * {"KiB": 1 / 1024, "MiB": 1, "GiB": 1024, "KB": 1 / 1000, "MB": 1, "GB": 1000}.get(m.group(2), 1)
    apps.append({
        "lang": NAMES[lang], "stack": STACK[lang],
        "image_mb": round(meta["image_bytes"] / 1e6, 1) if meta and meta.get("image_bytes") else None,
        "startup_ms": meta.get("compose_up_to_healthy_ms") if meta else None,
        "idle_mem_mib": round(idle, 1) if idle is not None else None,
    })


def write(name, rows):
    if not rows:
        return
    with open(os.path.join(OUT, name), "w", newline="") as f:
        w = csv.DictWriter(f, fieldnames=list(rows[0].keys()))
        w.writeheader()
        w.writerows(rows)
    print(f"{name}: {len(rows)} rows")


write("limits.csv", limits)
write("steps.csv", steps)
write("apps.csv", apps)
