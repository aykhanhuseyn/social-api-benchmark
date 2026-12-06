// Shared k6 code for all workloads.
//
// Env (pass with `k6 run -e NAME=value`):
//   BASE_URL      default http://nginx:80
//   RATE          requests (iterations) per second, default 100
//   DURATION      e.g. 60s, default 60s
//   PRE_VUS       pre-allocated VUs  (default clamp(RATE/10, 20, 500))
//   MAX_VUS       max VUs            (default clamp(RATE, 100, 3000))
//   JWT_SECRET    HS256 secret (compose default)
//   N_USERS       seeded users  (default 50000)   N_POSTS seeded posts (default 500000)
//   TOKEN_POOL    number of pre-signed JWTs (default 5000), SEED for the user-id PRNG (default 42)
//   SUMMARY_OUT   path of the JSON step summary written by handleSummary (optional)
//
// One iteration = one HTTP request, so RATE is requests per second.
import http from "k6/http";
import crypto from "k6/crypto";
import encoding from "k6/encoding";
import { SharedArray } from "k6/data";
import { Rate, Counter } from "k6/metrics";

function int(v, d) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : d;
}
function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}
function durationSeconds(s) {
  const m = String(s).match(/^(\d+)(ms|s|m|h)?$/);
  if (!m) return 60;
  const n = parseInt(m[1], 10);
  return { ms: n / 1000, s: n, m: n * 60, h: n * 3600 }[m[2] || "s"];
}

export const BASE_URL = (__ENV.BASE_URL || "http://nginx:80").replace(/\/+$/, "");
export const RATE = int(__ENV.RATE, 100);
export const DURATION = __ENV.DURATION || "60s";
export const N_USERS = int(__ENV.N_USERS, 50000);
export const N_POSTS = int(__ENV.N_POSTS, 500000);
const SECRET = __ENV.JWT_SECRET || "bench-secret-0123456789abcdef0123456789abcdef";
const TOKEN_POOL = int(__ENV.TOKEN_POOL, 5000);
const SEED = int(__ENV.SEED, 42);
const PRE_VUS = int(__ENV.PRE_VUS, clamp(Math.ceil(RATE / 10), 20, 500));
const MAX_VUS = Math.max(PRE_VUS, int(__ENV.MAX_VUS, clamp(RATE, 100, 3000)));

// ------------------------------------------------------------------------------------- JWT pool
function mulberry32(a) {
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const b64url = (s) => encoding.b64encode(s, "rawurl");

export function signJwt(sub, iat) {
  const h = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const p = b64url(JSON.stringify({ sub: String(sub), iat, exp: iat + 86400 }));
  const sig = encoding.b64encode(crypto.hmac("sha256", SECRET, `${h}.${p}`, "binary"), "rawurl");
  return `${h}.${p}.${sig}`;
}

// Signed once (in the init context of the first VU) and shared read-only by all VUs.
const TOKENS = new SharedArray("tokens", function () {
  const rnd = mulberry32(SEED);
  const iat = Math.floor(Date.now() / 1000);
  const out = [];
  for (let i = 0; i < TOKEN_POOL; i++) {
    const id = 1 + Math.floor(rnd() * N_USERS);
    out.push({ id, token: signJwt(id, iat) });
  }
  return out;
});

/** A random authenticated user {id, token}. */
export function pickUser() {
  return TOKENS[Math.floor(Math.random() * TOKENS.length)];
}

// ------------------------------------------------------------------------------- data ranges
/** Popular users are more likely (seed follows are skewed toward low ids). */
export function hotUserId(max = N_USERS) {
  return 1 + Math.floor(max * Math.pow(Math.random(), 2.5));
}
export function uniformUserId(max = N_USERS) {
  return 1 + Math.floor(Math.random() * max);
}
/** Post ids grow with created_at; recent posts are read more often. */
export function postId() {
  return Math.max(1, N_POSTS - Math.floor(N_POSTS * Math.pow(Math.random(), 3)));
}
export function tag() {
  return "tag" + (1 + Math.floor(200 * Math.pow(Math.random(), 2)));
}
// seed word list (infra/db/02-seed.sql) without the stop words "the" and "a"
const WORDS = [
  "today", "coffee", "code", "music", "great", "new", "love", "post", "world", "idea", "team", "weekend",
  "travel", "food", "photo", "city", "night", "morning", "build", "ship", "learn", "read", "book", "movie",
  "game", "run", "sun", "rain", "happy", "tired", "work", "home", "friends", "family", "launch", "release",
  "bug", "fix", "rust", "go", "java", "bun", "dotnet", "postgres", "redis", "fast", "slow", "performance",
];
export function word() {
  return WORDS[Math.floor(Math.random() * WORDS.length)];
}
export function sentence(n = 8) {
  const w = [];
  for (let i = 0; i < n; i++) w.push(word());
  if (Math.random() < 0.4) w.push("#" + tag());
  return w.join(" ");
}
/** Another user than `me`. */
export function otherUserId(me) {
  let id = hotUserId();
  if (id === me) id = (id % N_USERS) + 1;
  return id;
}

/** weighted([['a', 3, fn], ['b', 1, fn]]) → () => entry */
export function weighted(entries) {
  const total = entries.reduce((s, e) => s + e[1], 0);
  return function () {
    let r = Math.random() * total;
    for (const e of entries) {
      r -= e[1];
      if (r < 0) return e;
    }
    return entries[entries.length - 1];
  };
}

// ------------------------------------------------------------------------------------ requests
export const errors = new Rate("errors"); // true = unexpected status
const unexpected = new Counter("unexpected_status");

/**
 * One tagged request. A response with a status other than `expect` counts as an error.
 * opts: { token, json, body, expect }
 */
export function call(name, method, path, opts = {}) {
  const headers = {};
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  let body = opts.body === undefined ? null : opts.body;
  if (opts.json !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(opts.json);
  }
  const res = http.request(method, BASE_URL + path, body, { headers, tags: { name }, timeout: "30s" });
  const expect = opts.expect || 200;
  const bad = res.status !== expect;
  errors.add(bad, { name });
  if (bad) unexpected.add(1, { name, status: String(res.status) });
  return res;
}

// ------------------------------------------------------------------------------------- options
export function makeOptions(endpointNames) {
  const thresholds = {
    http_req_duration: ["p(95)<500", "p(99)<1000"],
    errors: ["rate<0.01"],
    http_req_failed: ["rate<0.01"],
  };
  // per-endpoint sub-metrics (they appear in the summary only when a threshold exists)
  for (const n of endpointNames) {
    thresholds[`http_req_duration{name:${n}}`] = ["p(95)<500"];
    thresholds[`errors{name:${n}}`] = ["rate<0.01"];
  }
  return {
    discardResponseBodies: true,
    summaryTrendStats: ["avg", "min", "med", "max", "p(90)", "p(95)", "p(99)"],
    scenarios: {
      main: {
        executor: "constant-arrival-rate",
        rate: RATE,
        timeUnit: "1s",
        duration: DURATION,
        preAllocatedVUs: PRE_VUS,
        maxVUs: MAX_VUS,
        gracefulStop: "10s",
      },
    },
    thresholds,
  };
}

// ------------------------------------------------------------------------------------- summary
const r1 = (x) => (typeof x === "number" ? Math.round(x * 100) / 100 : null);

export function summarize(workload, data) {
  const m = data.metrics;
  const val = (name, key) => (m[name] && m[name].values ? m[name].values[key] : undefined);
  const durS = durationSeconds(DURATION);
  const planned = RATE * durS;
  const dropped = val("dropped_iterations", "count") || 0;
  const reqs = val("http_reqs", "count") || 0;
  const errRate = reqs > 0 ? val("errors", "rate") || 0 : 1;
  const lat = {
    avg: r1(val("http_req_duration", "avg")),
    p50: r1(val("http_req_duration", "med")),
    p90: r1(val("http_req_duration", "p(90)")),
    p95: r1(val("http_req_duration", "p(95)")),
    p99: r1(val("http_req_duration", "p(99)")),
    max: r1(val("http_req_duration", "max")),
  };
  const endpoints = {};
  for (const key of Object.keys(m)) {
    const d = key.match(/^http_req_duration\{name:(.+)\}$/);
    if (d) {
      const v = m[key].values;
      endpoints[d[1]] = Object.assign(endpoints[d[1]] || {}, { p50: r1(v.med), p95: r1(v["p(95)"]), p99: r1(v["p(99)"]), max: r1(v.max) });
    }
    const e = key.match(/^errors\{name:(.+)\}$/);
    if (e) {
      const v = m[key].values;
      endpoints[e[1]] = Object.assign(endpoints[e[1]] || {}, { count: (v.passes || 0) + (v.fails || 0), err_rate: r1((v.rate || 0) * 100) / 100 });
    }
  }
  const reasons = [];
  if (!(lat.p95 < 500)) reasons.push(`p95 ${lat.p95} ms >= 500`);
  if (!(lat.p99 < 1000)) reasons.push(`p99 ${lat.p99} ms >= 1000`);
  if (!(errRate < 0.01)) reasons.push(`errors ${(errRate * 100).toFixed(2)}% >= 1%`);
  if (!(dropped < 0.01 * planned)) reasons.push(`dropped ${dropped} >= 1% of ${planned}`);
  if (reqs === 0) reasons.push("no requests");
  const out = {
    workload,
    base_url: BASE_URL,
    rate: RATE,
    duration_s: durS,
    planned_iterations: planned,
    iterations: val("iterations", "count") || 0,
    dropped_iterations: dropped,
    requests: reqs,
    achieved_rps: r1(val("http_reqs", "rate")),
    error_rate: errRate,
    http_req_failed_rate: val("http_req_failed", "rate") || 0,
    vus_max: val("vus_max", "max") || val("vus_max", "value") || null,
    latency_ms: lat,
    data_received_bytes: val("data_received", "count") || 0,
    endpoints,
    pass: reasons.length === 0,
    reasons,
    test_run_duration_ms: data.state ? data.state.testRunDurationMs : null,
  };
  const lines = [
    `${out.pass ? "PASS" : "FAIL"} ${workload} rate=${RATE}/s dur=${durS}s reqs=${reqs} achieved=${out.achieved_rps}/s ` +
      `p50=${lat.p50} p95=${lat.p95} p99=${lat.p99} ms errors=${(errRate * 100).toFixed(3)}% dropped=${dropped}` +
      (reasons.length ? ` (${reasons.join("; ")})` : ""),
  ];
  for (const [n, e] of Object.entries(endpoints).sort())
    lines.push(`  ${n.padEnd(20)} n=${String(e.count || 0).padStart(8)} p50=${e.p50} p95=${e.p95} p99=${e.p99} err=${((e.err_rate || 0) * 100).toFixed(2)}%`);
  const files = { stdout: lines.join("\n") + "\n" };
  if (__ENV.SUMMARY_OUT) files[__ENV.SUMMARY_OUT] = JSON.stringify(out, null, 2);
  return files;
}
