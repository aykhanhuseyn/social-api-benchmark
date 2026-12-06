#!/usr/bin/env bun
/**
 * Contract tests for the Social API (SPEC.md v1).
 *
 *   bun tests/contract.ts <baseUrl>          e.g. bun tests/contract.ts http://localhost:8082
 *
 * Env:
 *   JWT_SECRET        HS256 secret of the app (default: compose default)
 *   ONLY=<regex>      run only groups whose name matches (e.g. ONLY='media|avatar')
 *   REQ_TIMEOUT_MS    per-request timeout (default 20000)
 *   GROUP_TIMEOUT_MS  per-group timeout (default 120000)
 *
 * Every group creates its own users (random suffix), so the suite is re-runnable on the same DB
 * and groups do not depend on each other. Output: one PASS/FAIL line per check, then a summary.
 * Exit code 0 only if all checks pass.
 */
import sharp from "sharp";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

const BASE = (process.argv[2] ?? process.env.BASE_URL ?? "http://localhost:8080").replace(/\/+$/, "");
const SECRET = process.env.JWT_SECRET ?? "bench-secret-0123456789abcdef0123456789abcdef";
const ONLY = process.env.ONLY ? new RegExp(process.env.ONLY, "i") : null;
const REQ_TIMEOUT = Number(process.env.REQ_TIMEOUT_MS ?? 20000);
const GROUP_TIMEOUT = Number(process.env.GROUP_TIMEOUT_MS ?? 120000);
const RUN = randomBytes(3).toString("hex"); // 6 lower-case hex chars, makes usernames unique per run
const TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const SEED_USER = 1; // "user1" exists in dev and bench seeds
const SEED_ACTIVITY_USER = 50; // a seeded user with a few dozen posts spread over 30 days
const MISSING_ID = 2_000_000_000; // valid int64, never exists
const FIVE_MIB = 5 * 1024 * 1024;

// ------------------------------------------------------------------------------------------------
// output
let passed = 0;
let failed = 0;
const failures: string[] = [];
function record(name: string, ok: boolean, detail = "") {
  if (ok) {
    passed++;
    console.log(`PASS ${name}`);
  } else {
    failed++;
    const line = `FAIL ${name}${detail ? " — " + detail : ""}`;
    failures.push(line);
    console.log(line);
  }
}

// ------------------------------------------------------------------------------------------------
// http
type Res = {
  method: string;
  path: string;
  status: number;
  headers: Headers;
  bytes: Buffer;
  text: string;
  json: any;
};
type ReqOpts = { token?: string | null; json?: unknown; body?: any; headers?: Record<string, string> };

async function req(method: string, path: string, o: ReqOpts = {}): Promise<Res> {
  const headers: Record<string, string> = { ...(o.headers ?? {}) };
  if (o.token) headers["Authorization"] = `Bearer ${o.token}`;
  let body = o.body;
  if (o.json !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(o.json);
  }
  let r: Response;
  try {
    r = await fetch(BASE + path, {
      method,
      headers,
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(REQ_TIMEOUT),
    });
  } catch (e) {
    throw new Error(`${method} ${path}: request failed: ${(e as Error).message}`);
  }
  const bytes = Buffer.from(await r.arrayBuffer());
  const ct = r.headers.get("content-type") ?? "";
  const binary = /^(image|application\/pdf|application\/octet-stream)/.test(ct);
  const text = binary ? "" : bytes.toString("utf8");
  let json: any = undefined;
  if (!binary && text) {
    try {
      json = JSON.parse(text);
    } catch {
      /* not JSON */
    }
  }
  return { method, path, status: r.status, headers: r.headers, bytes, text, json };
}
const get = (path: string, token?: string | null) => req("GET", path, { token });
const post = (path: string, token: string | null, json?: unknown) => req("POST", path, { token, json });
const del = (path: string, token: string | null) => req("DELETE", path, { token });
const patch = (path: string, token: string | null, json: unknown) => req("PATCH", path, { token, json });
const ctype = (r: Res) => (r.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
const xc = (r: Res) => r.headers.get("x-cache");
const idsOf = (r: Res): any[] => (Array.isArray(r.json?.items) ? r.json.items.map((x: any) => x?.id) : []);

function snip(r: Res): string {
  const body = r.text
    ? r.text.slice(0, 220).replace(/\s+/g, " ")
    : `<${r.headers.get("content-type") ?? "no content-type"}, ${r.bytes.length} bytes>`;
  return `${r.method} ${r.path} → ${r.status} ${body}`;
}

// ------------------------------------------------------------------------------------------------
// schema validation (exact keys, types, nulls present)
const arr = (s: any) => ({ __arr: s });
const nul = (s: any) => ({ __nul: s });
const oneOf = (...v: any[]) => ({ __enum: v });

function validate(v: any, s: any, p = "$"): string[] {
  if (typeof s === "string") {
    const nullable = s.endsWith("?");
    const base = nullable ? s.slice(0, -1) : s;
    if (v === undefined) return [`${p} missing`];
    if (v === null) return nullable ? [] : [`${p} is null`];
    switch (base) {
      case "id":
        return Number.isSafeInteger(v) && v > 0 ? [] : [`${p} not a positive integer (${JSON.stringify(v)})`];
      case "int":
        return Number.isSafeInteger(v) && v >= 0 ? [] : [`${p} not a non-negative integer (${JSON.stringify(v)})`];
      case "str":
        return typeof v === "string" ? [] : [`${p} not a string (${JSON.stringify(v)})`];
      case "bool":
        return typeof v === "boolean" ? [] : [`${p} not a boolean (${JSON.stringify(v)})`];
      case "ts":
        return typeof v === "string" && TS_RE.test(v) ? [] : [`${p} bad timestamp (${JSON.stringify(v)})`];
      default:
        return [`schema error ${base}`];
    }
  }
  if (s.__nul) return v === null ? [] : v === undefined ? [`${p} missing`] : validate(v, s.__nul, p);
  if (v === undefined) return [`${p} missing`];
  if (s.__enum) return s.__enum.includes(v) ? [] : [`${p} not one of ${s.__enum.join("|")} (${JSON.stringify(v)})`];
  if (s.__arr) {
    if (!Array.isArray(v)) return [`${p} not an array`];
    return v.flatMap((x, i) => validate(x, s.__arr, `${p}[${i}]`));
  }
  if (v === null || typeof v !== "object" || Array.isArray(v)) return [`${p} not an object (${JSON.stringify(v)?.slice(0, 60)})`];
  const errs: string[] = [];
  for (const k of Object.keys(s)) {
    if (!(k in v)) errs.push(`${p}.${k} missing`);
    else errs.push(...validate(v[k], s[k], `${p}.${k}`));
  }
  for (const k of Object.keys(v)) if (!(k in s)) errs.push(`${p}.${k} unexpected field`);
  return errs;
}

const UserSummary = { id: "id", username: "str", display_name: "str", avatar_url: "str?" };
const UserPublic = {
  ...UserSummary,
  bio: "str",
  follower_count: "int",
  following_count: "int",
  post_count: "int",
  created_at: "ts",
};
const MeS = { ...UserPublic, email: "str" };
const MediaSummary = { id: "id", url: "str", thumb_url: "str", width: "int", height: "int" };
const MediaS = { ...MediaSummary, content_type: "str", size: "int", created_at: "ts" };
const PublicPost = {
  id: "id",
  body: "str",
  created_at: "ts",
  updated_at: "ts?",
  author: UserSummary,
  media: nul(MediaSummary),
  like_count: "int",
  comment_count: "int",
};
const PostS = { ...PublicPost, liked_by_me: "bool", bookmarked_by_me: "bool" };
const CommentS = { id: "id", post_id: "id", author: UserSummary, body: "str", created_at: "ts" };
const NotificationS = {
  id: "id",
  type: oneOf("follow", "like", "comment"),
  actor: UserSummary,
  post_id: "id?",
  created_at: "ts",
  read: "bool",
};
const MessageS = { id: "id", sender_id: "id", recipient_id: "id", body: "str", created_at: "ts", read_at: "ts?" };
const paged = (s: any) => ({ items: arr(s), next_cursor: "id?" });
const itemsOf = (s: any) => ({ items: arr(s) });
const UserStatsS = {
  user_id: "id",
  posts: "int",
  followers: "int",
  following: "int",
  likes_received: "int",
  comments_received: "int",
  top_hashtags: arr({ tag: "str", count: "int" }),
};

function stable(v: any): string {
  if (v === undefined) return "undefined";
  return JSON.stringify(v, (_k, x) =>
    x && typeof x === "object" && !Array.isArray(x)
      ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]]))
      : x,
  );
}

// ------------------------------------------------------------------------------------------------
// test context
class T {
  constructor(public group: string) {}
  check(name: string, ok: boolean, detail = ""): boolean {
    record(`${this.group} :: ${name}`, ok, ok ? "" : detail);
    return ok;
  }
  status(name: string, r: Res, expected: number | number[]): boolean {
    const exp = Array.isArray(expected) ? expected : [expected];
    return this.check(name, exp.includes(r.status), `expected ${exp.join("|")}, got ${snip(r)}`);
  }
  err(name: string, r: Res, status: number, code: string): boolean {
    const ok = r.status === status && r.json?.error?.code === code && typeof r.json?.error?.message === "string";
    return this.check(name, ok, `expected ${status} {"error":{"code":"${code}","message":…}}, got ${snip(r)}`);
  }
  shape(name: string, v: any, schema: any): boolean {
    const e = validate(v, schema);
    return this.check(name, e.length === 0, e.slice(0, 6).join("; ") + (e.length > 6 ? ` (+${e.length - 6} more)` : ""));
  }
  eq(name: string, actual: any, expected: any): boolean {
    const a = stable(actual);
    const b = stable(expected);
    return this.check(name, a === b, `expected ${b.slice(0, 400)} got ${a.slice(0, 400)}`);
  }
}
function must(r: Res, status: number, what: string): Res {
  if (r.status !== status) throw new Error(`setup step "${what}" failed: ${snip(r)}`);
  return r;
}

const groups: [string, (t: T) => Promise<void>][] = [];
function group(name: string, fn: (t: T) => Promise<void>) {
  groups.push([name, fn]);
}

// ------------------------------------------------------------------------------------------------
// fixtures: users, tokens, posts
type U = { id: number; username: string; email: string; password: string; token: string };
let seq = 0;
async function mkUser(tag = "u", username?: string): Promise<U> {
  seq++;
  const name = username ?? `ct${RUN}${tag}${seq}`;
  const email = `${name.toLowerCase()}@example.com`;
  const password = "password123";
  const r = await post("/api/auth/register", null, { username: name, email, password });
  if (r.status !== 201 || !r.json?.token || !r.json?.user?.id) throw new Error(`setup: register ${name} failed: ${snip(r)}`);
  return { id: r.json.user.id, username: name, email, password, token: r.json.token };
}
const summary = (u: U) => ({ id: u.id, username: u.username, display_name: u.username, avatar_url: null });

async function mkPost(u: U, body: string, extra: Record<string, unknown> = {}): Promise<any> {
  const r = must(await post("/api/posts", u.token, { body, ...extra }), 201, `create post as ${u.username}`);
  return r.json;
}

const b64u = (x: Buffer | string) => Buffer.from(x).toString("base64url");
function signJwt(payload: object, o: { secret?: string; header?: Record<string, unknown> } = {}): string {
  const header = o.header ?? { alg: "HS256", typ: "JWT" };
  const h = b64u(JSON.stringify(header));
  const p = b64u(JSON.stringify(payload));
  const algo = ({ HS256: "sha256", HS384: "sha384", HS512: "sha512" } as Record<string, string>)[String(header.alg)];
  const sig = algo ? createHmac(algo, o.secret ?? SECRET).update(`${h}.${p}`).digest("base64url") : "";
  return `${h}.${p}.${sig}`;
}
function tokenFor(id: number | string, ttl = 86400): string {
  const iat = Math.floor(Date.now() / 1000);
  return signJwt({ sub: String(id), iat, exp: iat + ttl });
}
function decodeJwt(tok: string): { header: any; payload: any; valid: boolean } {
  const [h, p, s] = tok.split(".");
  const expect = createHmac("sha256", SECRET).update(`${h}.${p}`).digest();
  const got = Buffer.from(s ?? "", "base64url");
  return {
    header: JSON.parse(Buffer.from(h, "base64url").toString()),
    payload: JSON.parse(Buffer.from(p, "base64url").toString()),
    valid: got.length === expect.length && timingSafeEqual(got, expect),
  };
}
const randLetters = (n: number) =>
  Array.from(randomBytes(n), (b) => String.fromCharCode(97 + (b % 26))).join("");

// ------------------------------------------------------------------------------------------------
// images
async function makeJpeg(w: number, h: number, fn?: (x: number, y: number) => [number, number, number], quality = 90) {
  const raw = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const [r, g, b] = fn ? fn(x, y) : [(x * 255) / w, (y * 255) / h, ((x ^ y) * 3) & 255];
      const i = (y * w + x) * 3;
      raw[i] = r;
      raw[i + 1] = g;
      raw[i + 2] = b;
    }
  return sharp(raw, { raw: { width: w, height: h, channels: 3 } }).jpeg({ quality }).toBuffer();
}
async function solidPng(w: number, h: number, bg: { r: number; g: number; b: number; alpha?: number }, channels: 3 | 4 = 3) {
  return sharp({ create: { width: w, height: h, channels, background: { alpha: 1, ...bg } } }).png().toBuffer();
}
const GIF_1x1 = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");

async function decode(buf: Buffer): Promise<{ w: number; h: number; ch: number; data: Buffer }> {
  const { data, info } = await sharp(buf).toColourspace("srgb").raw().toBuffer({ resolveWithObject: true });
  return { w: info.width, h: info.height, ch: info.channels, data };
}
async function dims(buf: Buffer): Promise<{ w?: number; h?: number; format?: string }> {
  try {
    const m = await sharp(buf).metadata();
    return { w: m.width, h: m.height, format: m.format };
  } catch (e) {
    return { format: `undecodable: ${(e as Error).message}` };
  }
}
function pngIhdr(buf: Buffer) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (buf.length < 33 || !buf.subarray(0, 8).equals(sig) || buf.toString("ascii", 12, 16) !== "IHDR") return null;
  return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20), depth: buf[24], colorType: buf[25] };
}
const isJpeg = (b: Buffer) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;

/** Compare a PNG (any 8-bit RGB/RGBA/palette) against an expected RGB buffer. "" = identical. */
async function comparePng(buf: Buffer, expected: Uint8Array, w: number, h: number): Promise<string> {
  let img;
  try {
    img = await decode(buf);
  } catch (e) {
    return `cannot decode PNG: ${(e as Error).message}`;
  }
  if (img.w !== w || img.h !== h) return `size ${img.w}x${img.h}, expected ${w}x${h}`;
  if (img.ch < 3) return `decoded with ${img.ch} channels`;
  let diff = 0;
  let first = "";
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * img.ch;
      const j = (y * w + x) * 3;
      const r = img.data[i], g = img.data[i + 1], b = img.data[i + 2];
      const a = img.ch === 4 ? img.data[i + 3] : 255;
      if (r !== expected[j] || g !== expected[j + 1] || b !== expected[j + 2] || a !== 255) {
        if (!diff)
          first = `first at (x=${x},y=${y}): got rgba(${r},${g},${b},${a}) expected rgb(${expected[j]},${expected[j + 1]},${expected[j + 2]})`;
        diff++;
      }
    }
  return diff ? `${diff} of ${w * h} pixels differ; ${first}` : "";
}

/** SPEC §7.3 */
function identiconExpected(username: string): Uint8Array {
  const hash = createHash("sha256").update(username.toLowerCase()).digest();
  const W = 250;
  const px = new Uint8Array(W * W * 3).fill(240);
  const fill = (cx: number, cy: number) => {
    for (let y = cy * 50; y < cy * 50 + 50; y++)
      for (let x = cx * 50; x < cx * 50 + 50; x++) {
        const i = (y * W + x) * 3;
        px[i] = hash[0];
        px[i + 1] = hash[1];
        px[i + 2] = hash[2];
      }
  };
  for (let r = 0; r < 5; r++)
    for (let c = 0; c < 3; c++)
      if (hash[3 + r * 3 + c] % 2 === 0) {
        fill(c, r);
        fill(4 - c, r);
      }
  return px;
}

/** SPEC §7.4 */
function activityExpected(counts: number[]): Uint8Array {
  const W = 600, H = 200;
  const px = new Uint8Array(W * H * 3).fill(255);
  const set = (x: number, y: number, c: number[]) => {
    const i = (y * W + x) * 3;
    px[i] = c[0];
    px[i + 1] = c[1];
    px[i + 2] = c[2];
  };
  for (let x = 5; x <= 594; x++) set(x, 190, [156, 163, 175]);
  const max = Math.max(...counts);
  for (let i = 0; i < 30; i++) {
    const h = max === 0 ? 0 : Math.floor((counts[i] * 170 + Math.floor(max / 2)) / max);
    for (let x = 10 + 19 * i; x <= 10 + 19 * i + 14; x++)
      for (let y = 190 - h; y <= 189; y++) set(x, y, [59, 130, 246]);
  }
  return px;
}
function utcDay(d: Date) {
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}
/** index 29 = today (UTC), 0 = 29 days ago; -1 when outside the window */
function activityIndex(createdAt: string, today: Date): number {
  const days = Math.round((utcDay(today) - utcDay(new Date(createdAt))) / 86400000);
  return days >= 0 && days <= 29 ? 29 - days : -1;
}
function serverNow(r: Res): Date {
  const d = r.headers.get("date");
  const t = d ? new Date(d) : new Date();
  return isNaN(t.getTime()) ? new Date() : t;
}

async function upload(path: string, token: string | null, data: Buffer | null, o: { field?: string; filename?: string; type?: string } = {}) {
  const fd = new FormData();
  if (data) fd.append(o.field ?? "file", new Blob([data], { type: o.type ?? "application/octet-stream" }), o.filename ?? "upload.bin");
  else fd.append("other", "no file here");
  return req("POST", path, { token, body: fd });
}
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

// ================================================================================================
// groups
// ================================================================================================

group("system", async (t) => {
  let r = await get("/health");
  t.status("GET /health → 200", r, 200);
  t.eq("GET /health body", r.json, { status: "ok" });
  t.check("GET /health Content-Type application/json", ctype(r) === "application/json", `content-type=${r.headers.get("content-type")}`);
  r = await get("/health/ready");
  t.status("GET /health/ready → 200", r, 200);
  t.eq("GET /health/ready body", r.json, { status: "ok" });
  r = await get("/api/does-not-exist");
  t.err("unknown /api route → 404 not_found", r, 404, "not_found");
  t.check("error Content-Type application/json", ctype(r) === "application/json", `content-type=${r.headers.get("content-type")}`);
  r = await get("/nope");
  t.err("unknown root route → 404 not_found", r, 404, "not_found");
  const tok = tokenFor(SEED_USER);
  r = await get("/api/users/1/no-such-thing", tok);
  t.err("unknown nested route /api/users/1/no-such-thing → 404", r, 404, "not_found");
  r = await req("PUT", "/api/feed", { token: tok, json: {} });
  t.check("unlisted method on known path → 404 (405 tolerated)", [404, 405].includes(r.status), snip(r));
  r = await get("/api/users/suggestions", tok);
  t.status("/api/users/suggestions wins over /api/users/{id} → 200", r, 200);
  r = await get("/api/users/by-username/user1", tok);
  t.check("/api/users/by-username/user1 wins over /api/users/{id}", r.status === 200 && r.json?.id === 1, snip(r));
});

group("auth.register", async (t) => {
  seq++;
  const username = `ct${RUN}Reg${seq}`;
  const email = `${username}@Example.COM`;
  const r = await post("/api/auth/register", null, { username, email, password: "password123", extra_field: "ignored" });
  t.status("register → 201 (unknown fields ignored)", r, 201);
  t.shape("register body {token, user: Me}", r.json, { token: "str", user: MeS });
  const u = r.json?.user ?? {};
  t.check("email stored lower-case", u.email === email.toLowerCase(), `email=${u.email}`);
  t.eq(
    "new user defaults (display_name = username, bio '', counters 0, avatar_url null)",
    { username: u.username, display_name: u.display_name, bio: u.bio, avatar_url: u.avatar_url, f1: u.follower_count, f2: u.following_count, p: u.post_count },
    { username, display_name: username, bio: "", avatar_url: null, f1: 0, f2: 0, p: 0 },
  );
  if (typeof r.json?.token === "string") {
    const j = decodeJwt(r.json.token);
    t.eq("token header {alg:HS256,typ:JWT}", j.header, { alg: "HS256", typ: "JWT" });
    t.check("token sub = user id as string", j.payload.sub === String(u.id), JSON.stringify(j.payload));
    t.check(
      "token exp = iat + 86400, iat ≈ now",
      j.payload.exp - j.payload.iat === 86400 && Math.abs(j.payload.iat - Date.now() / 1000) < 300,
      JSON.stringify(j.payload),
    );
    t.check("token signature valid with JWT_SECRET", j.valid, "HMAC-SHA256 mismatch");
    const me = await get("/api/me", r.json.token);
    t.check("register token works on /api/me", me.status === 200 && me.json?.id === u.id, snip(me));
  }
  let d = await post("/api/auth/register", null, { username: username.toUpperCase(), email: `o${RUN}${seq}@example.com`, password: "password123" });
  t.err("duplicate username (case-insensitive) → 409 conflict", d, 409, "conflict");
  d = await post("/api/auth/register", null, { username: `ct${RUN}Dup${++seq}`, email: email.toUpperCase(), password: "password123" });
  t.err("duplicate email (case-insensitive) → 409 conflict", d, 409, "conflict");

  const base = () => {
    const n = `ct${RUN}v${++seq}`;
    return { username: n, email: `${n}@example.com`, password: "password123" } as Record<string, unknown>;
  };
  const without = (k: string) => {
    const b = base();
    delete b[k];
    return b;
  };
  const bad: [string, Record<string, unknown>][] = [
    ["username too short (2)", { ...base(), username: "ab" }],
    ["username bad chars", { ...base(), username: "bad-name!" }],
    ["username 31 chars", { ...base(), username: "a".repeat(31) }],
    ["username not a string", { ...base(), username: 12345 }],
    ["email without @", { ...base(), email: "not-an-email" }],
    ["email without dot in domain", { ...base(), email: "a@b" }],
    ["email with space", { ...base(), email: "a b@example.com" }],
    ["email > 254 chars", { ...base(), email: "a".repeat(250) + "@example.com" }],
    ["password 7 chars", { ...base(), password: "1234567" }],
    ["password 73 chars", { ...base(), password: "p".repeat(73) }],
    ["display_name blank after trim", { ...base(), display_name: "   " }],
    ["display_name 51 chars", { ...base(), display_name: "d".repeat(51) }],
    ["missing username", without("username")],
    ["missing email", without("email")],
    ["missing password", without("password")],
  ];
  for (const [name, body] of bad) t.err(`${name} → 400`, await post("/api/auth/register", null, body), 400, "bad_request");

  const n30 = `ct${RUN}b${++seq}`.padEnd(30, "_");
  let ok = await post("/api/auth/register", null, { username: n30, email: `${n30}@example.com`, password: "p".repeat(72), display_name: "😀".repeat(50) });
  t.status("boundaries accepted: username 30, password 72, display_name 50 code points (emoji)", ok, 201);
  ok = await post("/api/auth/register", null, { ...base(), display_name: "  Jane Doe  " });
  t.check("display_name is trimmed", ok.status === 201 && ok.json?.user?.display_name === "Jane Doe", snip(ok));
  const bj = await req("POST", "/api/auth/register", { body: '{"username": "x",', headers: { "Content-Type": "application/json" } });
  t.err("malformed JSON → 400", bj, 400, "bad_request");
});

group("auth.login+refresh", async (t) => {
  const u = await mkUser("li");
  let r = await post("/api/auth/login", null, { username: u.username, password: u.password });
  t.status("login → 200", r, 200);
  t.shape("login body {token, user: Me}", r.json, { token: "str", user: MeS });
  t.check("login returns the right user", r.json?.user?.id === u.id && r.json?.user?.email === u.email, snip(r));
  if (typeof r.json?.token === "string") {
    const j = decodeJwt(r.json.token);
    t.check("login token valid HS256 with sub = id", j.valid && j.payload.sub === String(u.id) && j.payload.exp - j.payload.iat === 86400, JSON.stringify(j.payload));
  }
  r = await post("/api/auth/login", null, { username: u.username.toUpperCase(), password: u.password });
  t.check("login username is case-insensitive", r.status === 200 && r.json?.user?.id === u.id, snip(r));
  r = await post("/api/auth/login", null, { username: u.username, password: "wrong-password" });
  t.err("wrong password → 401", r, 401, "unauthorized");
  r = await post("/api/auth/login", null, { username: `nouser${RUN}${++seq}`, password: "password123" });
  t.err("unknown user → 401", r, 401, "unauthorized");
  r = await post("/api/auth/login", null, { username: "user1", password: "password123" });
  t.check("seeded user1 / password123 ($2a$ bcrypt hash) → 200", r.status === 200 && r.json?.user?.id === 1, snip(r));

  r = await post("/api/auth/refresh", u.token);
  t.status("refresh → 200", r, 200);
  t.shape("refresh body {token}", r.json, { token: "str" });
  if (typeof r.json?.token === "string") {
    const j = decodeJwt(r.json.token);
    t.check("refreshed token: same sub, valid signature, exp = iat + 86400", j.valid && j.payload.sub === String(u.id) && j.payload.exp - j.payload.iat === 86400, JSON.stringify(j.payload));
    const me = await get("/api/me", r.json.token);
    t.check("refreshed token works", me.status === 200 && me.json?.id === u.id, snip(me));
  }
  t.err("refresh without token → 401", await post("/api/auth/refresh", null), 401, "unauthorized");
});

group("auth.tokens", async (t) => {
  const now = Math.floor(Date.now() / 1000);
  const good = tokenFor(SEED_USER);
  const r = await get("/api/me", good);
  t.check("token minted by the test with JWT_SECRET is accepted (stateless)", r.status === 200 && r.json?.id === SEED_USER, snip(r));
  const pl = { sub: "1", iat: now, exp: now + 3600 };
  const [gh, , gs] = good.split(".");
  const noneHeader = b64u(JSON.stringify({ alg: "none", typ: "JWT" }));
  const noneBody = b64u(JSON.stringify(pl));
  const noneSigned = `${noneHeader}.${noneBody}.${createHmac("sha256", SECRET).update(`${noneHeader}.${noneBody}`).digest("base64url")}`;
  const bearer = (tok: string) => ({ Authorization: `Bearer ${tok}` });
  const cases: [string, Record<string, string>][] = [
    ["no Authorization header", {}],
    ["Bearer garbage", bearer("garbage")],
    ["Bearer with empty token", { Authorization: "Bearer " }],
    ["Basic scheme", { Authorization: `Basic ${Buffer.from("user1:password123").toString("base64")}` }],
    ["token without 'Bearer ' prefix", { Authorization: good }],
    ["expired (exp = now - 3600)", bearer(signJwt({ sub: "1", iat: now - 90000, exp: now - 3600 }))],
    ["expired beyond 30 s leeway (exp = now - 120)", bearer(signJwt({ sub: "1", iat: now - 86520, exp: now - 120 }))],
    ["missing exp", bearer(signJwt({ sub: "1", iat: now }))],
    ["alg=none, empty signature", bearer(`${noneHeader}.${noneBody}.`)],
    ["alg=none with an HS256 signature", bearer(noneSigned)],
    ["alg=HS512 (only HS256 allowed)", bearer(signJwt(pl, { header: { alg: "HS512", typ: "JWT" } }))],
    ["wrong secret", bearer(signJwt(pl, { secret: "wrong-secret-0123456789abcdef0123456789" }))],
    ["tampered payload (sub changed, old signature)", bearer(`${gh}.${b64u(JSON.stringify({ ...pl, sub: "2" }))}.${gs}`)],
    ["sub not numeric", bearer(signJwt({ ...pl, sub: "abc" }))],
    ["sub = 0", bearer(signJwt({ ...pl, sub: "0" }))],
    ["sub negative", bearer(signJwt({ ...pl, sub: "-1" }))],
  ];
  for (const [name, headers] of cases) t.err(`${name} → 401`, await req("GET", "/api/me", { headers }), 401, "unauthorized");
});

group("auth.login-rate-limit", async (t) => {
  const name = `rl${RUN}${++seq}q`;
  const statuses: number[] = [];
  for (let i = 1; i <= 10; i++) statuses.push((await post("/api/auth/login", null, { username: name, password: "wrongpass1" })).status);
  t.check("attempts 1..10 (unknown user) → 401", statuses.every((s) => s === 401), `statuses=${statuses.join(",")}`);
  t.err("11th attempt (upper-case username, key = lower(username)) → 429 rate_limited", await post("/api/auth/login", null, { username: name.toUpperCase(), password: "wrongpass1" }), 429, "rate_limited");
  const u = await mkUser("rl");
  for (let i = 1; i <= 10; i++) await post("/api/auth/login", null, { username: u.username, password: "wrongpass1" });
  t.err("11th attempt with the CORRECT password → 429 (limit checked first)", await post("/api/auth/login", null, { username: u.username, password: u.password }), 429, "rate_limited");
});

group("auth.login-precheck (SPEC §4: bad format → 401 before rate limit)", async (t) => {
  const bad: [string, Record<string, unknown>][] = [
    ["username with '-'", { username: `bad-${RUN}`, password: "password123" }],
    ["username 31 chars", { username: "a".repeat(31), password: "password123" }],
    ["username 2 chars", { username: "ab", password: "password123" }],
    ["username not a string", { username: 12345, password: "password123" }],
    ["missing username", { password: "password123" }],
    ["empty password", { username: "user1", password: "" }],
    ["password 73 chars", { username: "user1", password: "p".repeat(73) }],
    ["password not a string", { username: "user1", password: 123 }],
  ];
  for (const [name, body] of bad) t.err(`${name} → 401`, await post("/api/auth/login", null, body), 401, "unauthorized");
  // a bad-format username must never touch the rate limiter: 12 attempts stay 401 (never 429)
  const longName = `x${RUN}`.padEnd(40, "z");
  const st: number[] = [];
  for (let i = 0; i < 12; i++) st.push((await post("/api/auth/login", null, { username: longName, password: "wrongpass1" })).status);
  t.check("12 attempts with a 40-char username → all 401, no 429 (no Redis key)", st.every((s) => s === 401), `statuses=${st.join(",")}`);
});

group("input-hardening (invalid UTF-8 / NUL never gives 500)", async (t) => {
  const u = await mkUser("ih");
  const no500 = (name: string, r: Res, allowed: number[]) =>
    t.check(`${name} → ${allowed.join("|")} (never 500)`, allowed.includes(r.status), snip(r));
  // frameworks may decode %FF leniently to U+FFFD (→ 200, empty) or reject it (→ 400); both are fine
  no500("search q=%FF (invalid UTF-8)", await get("/api/search/posts?q=%FF", u.token), [200, 400]);
  no500("search q with NUL", await get("/api/search/posts?q=a%00b", u.token), [400]);
  no500("by-username %FF", await get("/api/users/by-username/%FF", u.token), [400, 404]);
  no500("by-username with NUL", await get("/api/users/by-username/a%00b", u.token), [400, 404]);
  no500("search users q=%FF", await get("/api/search/users?q=%FF", u.token), [400]);
  no500("hashtag %FF", await get("/api/hashtags/%FF/posts", u.token), [400]);
  no500("create post with NUL", await post("/api/posts", u.token, { body: "hello\u0000world" }), [400]);
  no500("comment with NUL", await post(`/api/posts/1/comments`, u.token, { body: "a\u0000b" }), [400]);
  no500("message with NUL", await post(`/api/conversations/1/messages`, u.token, { body: "a\u0000b" }), [400]);
  no500("PATCH /api/me bio with NUL", await patch("/api/me", u.token, { bio: "a\u0000b" }), [400]);
  no500("register display_name with NUL", await post("/api/auth/register", null, { username: `ct${RUN}n${++seq}`, email: `ct${RUN}n${seq}@example.com`, password: "password123", display_name: "a\u0000b" }), [400]);
  const lone = await req("POST", "/api/posts", { token: u.token, body: '{"body":"bad \\ud800 surrogate"}', headers: { "Content-Type": "application/json" } });
  no500("post body with lone surrogate escape", lone, [201, 400]);
});

group("auth.required (all 50 non-public endpoints → 401 without token)", async (t) => {
  const eps: [string, string][] = [
    ["POST", "/api/auth/refresh"], ["GET", "/api/me"], ["PATCH", "/api/me"], ["PUT", "/api/me/password"],
    ["POST", "/api/me/avatar"], ["GET", "/api/me/bookmarks"], ["GET", "/api/me/likes"], ["GET", "/api/me/export.pdf"],
    ["GET", "/api/users/1"], ["GET", "/api/users/by-username/user1"], ["GET", "/api/users/1/posts"],
    ["GET", "/api/users/1/followers"], ["GET", "/api/users/1/following"], ["POST", "/api/users/1/follow"],
    ["DELETE", "/api/users/1/follow"], ["GET", "/api/users/1/relationship"], ["GET", "/api/users/1/mutuals"],
    ["GET", "/api/users/suggestions"], ["GET", "/api/users/1/stats"], ["GET", "/api/users/1/activity.png"],
    ["POST", "/api/posts"], ["GET", "/api/posts/1"], ["PATCH", "/api/posts/1"], ["DELETE", "/api/posts/1"],
    ["POST", "/api/posts/1/like"], ["DELETE", "/api/posts/1/like"], ["GET", "/api/posts/1/likes"],
    ["GET", "/api/posts/1/comments"], ["POST", "/api/posts/1/comments"], ["DELETE", "/api/comments/1"],
    ["POST", "/api/posts/1/bookmark"], ["DELETE", "/api/posts/1/bookmark"], ["GET", "/api/feed"],
    ["GET", "/api/feed/global"], ["GET", "/api/trending/posts"], ["GET", "/api/search/posts?q=coffee"],
    ["GET", "/api/search/users?q=user"], ["GET", "/api/hashtags/tag1/posts"], ["GET", "/api/trending/hashtags"],
    ["GET", "/api/notifications"], ["GET", "/api/notifications/unread-count"], ["POST", "/api/notifications/read-all"],
    ["GET", "/api/conversations"], ["GET", "/api/conversations/1/messages"], ["POST", "/api/conversations/1/messages"],
    ["POST", "/api/conversations/1/read"], ["POST", "/api/media"], ["GET", "/api/media/1"], ["GET", "/api/stats"],
    ["GET", "/api/leaderboard"],
  ];
  t.check("endpoint list has 50 entries", eps.length === 50, `${eps.length}`);
  for (const [m, p] of eps) {
    const body = ["POST", "PATCH", "PUT"].includes(m) && !p.includes("avatar") && !p.endsWith("/media") ? { body: "x" } : undefined;
    t.err(`${m} ${p} → 401`, await req(m, p, { json: body }), 401, "unauthorized");
  }
  for (const p of ["/api/users/1/identicon.png", "/api/users/1/avatar", "/api/media/1/raw", "/api/media/1/thumb"]) {
    const r = await get(p);
    t.check(`public ${p} does not need auth (200/404, not 401)`, r.status === 200 || r.status === 404, snip(r));
  }
});

group("path-params", async (t) => {
  const tok = tokenFor(SEED_USER);
  const bad: [string, string][] = [
    ["GET", "/api/posts/abc"], ["GET", "/api/posts/0"], ["GET", "/api/posts/-1"], ["GET", "/api/posts/1.5"],
    ["GET", "/api/users/abc"], ["GET", "/api/users/0/posts"], ["GET", "/api/users/x/stats"],
    ["GET", "/api/media/abc"], ["DELETE", "/api/comments/abc"], ["GET", "/api/conversations/abc/messages"],
    ["POST", "/api/posts/abc/like"], ["POST", "/api/users/abc/follow"],
    ["GET", "/api/users/abc/identicon.png"], ["GET", "/api/media/0/raw"],
  ];
  for (const [m, p] of bad) t.err(`${m} ${p} → 400`, await req(m, p, { token: tok }), 400, "bad_request");
  const r = await get("/api/posts/99999999999999999999", tok);
  t.check("id overflowing int64 → 400 (404 tolerated), never 500", r.status === 400 || r.status === 404, snip(r));
});

group("me", async (t) => {
  const u = await mkUser("me");
  let r = await get("/api/me", u.token);
  t.status("GET /api/me → 200", r, 200);
  t.shape("GET /api/me shape Me", r.json, MeS);
  t.eq("GET /api/me identity", { id: r.json?.id, username: r.json?.username, email: r.json?.email }, { id: u.id, username: u.username, email: u.email });
  r = await patch("/api/me", u.token, { display_name: "  New Name  ", bio: "  hello bio  " });
  t.status("PATCH /api/me → 200", r, 200);
  t.shape("PATCH /api/me shape Me", r.json, MeS);
  t.eq("PATCH trims display_name and bio", { d: r.json?.display_name, b: r.json?.bio }, { d: "New Name", b: "hello bio" });
  r = await patch("/api/me", u.token, { bio: "only bio" });
  t.eq("PATCH with only bio keeps display_name", { d: r.json?.display_name, b: r.json?.bio }, { d: "New Name", b: "only bio" });
  r = await get("/api/me", u.token);
  t.eq("GET /api/me reflects PATCH", { d: r.json?.display_name, b: r.json?.bio }, { d: "New Name", b: "only bio" });
  r = await patch("/api/me", u.token, { bio: "😀".repeat(280) });
  t.check("bio of 280 code points (emoji) accepted", r.status === 200 && r.json?.bio === "😀".repeat(280), snip(r));
  r = await patch("/api/me", u.token, { bio: "" });
  t.check("empty bio accepted", r.status === 200 && r.json?.bio === "", snip(r));
  t.err("display_name '' → 400", await patch("/api/me", u.token, { display_name: "" }), 400, "bad_request");
  t.err("display_name blank → 400", await patch("/api/me", u.token, { display_name: "   " }), 400, "bad_request");
  t.err("display_name 51 → 400", await patch("/api/me", u.token, { display_name: "x".repeat(51) }), 400, "bad_request");
  t.err("bio 281 → 400", await patch("/api/me", u.token, { bio: "x".repeat(281) }), 400, "bad_request");
  t.err("bio 281 code points (emoji) → 400", await patch("/api/me", u.token, { bio: "😀".repeat(281) }), 400, "bad_request");
  t.err("JSON body > 64 KiB → 413", await patch("/api/me", u.token, { bio: "x".repeat(70000) }), 413, "payload_too_large");
  t.err("malformed JSON → 400", await req("PATCH", "/api/me", { token: u.token, body: "{", headers: { "Content-Type": "application/json" } }), 400, "bad_request");
});

group("me.password", async (t) => {
  const u = await mkUser("pw");
  t.err("wrong current password → 403", await req("PUT", "/api/me/password", { token: u.token, json: { current_password: "nope-nope", new_password: "newpassword1" } }), 403, "forbidden");
  t.err("new password 7 chars → 400", await req("PUT", "/api/me/password", { token: u.token, json: { current_password: u.password, new_password: "short12" } }), 400, "bad_request");
  t.err("new password 73 chars → 400", await req("PUT", "/api/me/password", { token: u.token, json: { current_password: u.password, new_password: "p".repeat(73) } }), 400, "bad_request");
  const r = await req("PUT", "/api/me/password", { token: u.token, json: { current_password: u.password, new_password: "newpassword1" } });
  t.status("change password → 204", r, 204);
  t.check("204 has empty body", r.bytes.length === 0, `${r.bytes.length} bytes`);
  t.err("login with old password → 401", await post("/api/auth/login", null, { username: u.username, password: u.password }), 401, "unauthorized");
  const l = await post("/api/auth/login", null, { username: u.username, password: "newpassword1" });
  t.check("login with new password → 200", l.status === 200 && l.json?.user?.id === u.id, snip(l));
});

group("cache.user", async (t) => {
  const u = await mkUser("ca");
  const v = await mkUser("cv");
  const p = `/api/users/${u.id}`;
  const r1 = await get(p, v.token);
  t.status("GET /api/users/{id} → 200", r1, 200);
  t.shape("UserPublic shape (no email)", r1.json, UserPublic);
  t.check("first GET → X-Cache: MISS", xc(r1) === "MISS", `X-Cache=${xc(r1)}`);
  const r2 = await get(p, v.token);
  t.check("second GET → X-Cache: HIT", xc(r2) === "HIT", `X-Cache=${xc(r2)}`);
  t.check("HIT body identical to MISS body", r2.text === r1.text, `MISS=${r1.text.slice(0, 120)} HIT=${r2.text.slice(0, 120)}`);
  must(await patch("/api/me", u.token, { display_name: "Cached Name" }), 200, "PATCH /api/me");
  const r3 = await get(p, v.token);
  t.check("after PATCH /api/me → X-Cache: MISS (invalidated)", xc(r3) === "MISS", `X-Cache=${xc(r3)}`);
  t.check("after PATCH /api/me → new display_name served", r3.json?.display_name === "Cached Name", snip(r3));
  const r4 = await get(p, v.token);
  t.check("then HIT again with new value", xc(r4) === "HIT" && r4.json?.display_name === "Cached Name", `X-Cache=${xc(r4)} ${snip(r4)}`);
  t.err("GET /api/users/{missing} → 404", await get(`/api/users/${MISSING_ID}`, v.token), 404, "not_found");
});

group("cache.global (stats, leaderboard, trending)", async (t) => {
  const tok = tokenFor(SEED_USER);
  const eps: [string, string, any][] = [
    ["stats", "/api/stats", { users: "int", posts: "int", comments: "int", likes: "int", follows: "int", generated_at: "ts" }],
    ["leaderboard", "/api/leaderboard", itemsOf(UserPublic)],
    ["trending posts", "/api/trending/posts", itemsOf(PublicPost)],
    ["trending hashtags", "/api/trending/hashtags", itemsOf({ tag: "str", post_count: "int" })],
  ];
  const bodies: Record<string, any> = {};
  for (const [name, path, schema] of eps) {
    const r1 = await get(path, tok);
    const r2 = await get(path, tok);
    t.status(`${name} → 200`, r1, 200);
    t.shape(`${name} shape`, r1.json, schema);
    t.check(`${name} X-Cache is HIT or MISS`, xc(r1) === "HIT" || xc(r1) === "MISS", `X-Cache=${xc(r1)}`);
    t.check(`${name} second call → X-Cache: HIT, identical body`, xc(r2) === "HIT" && r2.text === r1.text, `X-Cache=${xc(r2)}`);
    bodies[name] = r1.json;
  }
  const lb: any[] = bodies["leaderboard"]?.items ?? [];
  t.check("leaderboard has 20 items", lb.length === 20, `${lb.length}`);
  t.check(
    "leaderboard sorted by follower_count desc, id asc",
    lb.every((x, i) => i === 0 || lb[i - 1].follower_count > x.follower_count || (lb[i - 1].follower_count === x.follower_count && lb[i - 1].id < x.id)),
    JSON.stringify(lb.map((x) => [x.id, x.follower_count])),
  );
  const tp: any[] = bodies["trending posts"]?.items ?? [];
  t.check("trending posts: 1..20 items", tp.length >= 1 && tp.length <= 20, `${tp.length}`);
  t.check(
    "trending posts sorted by like_count desc, id desc",
    tp.every((x, i) => i === 0 || tp[i - 1].like_count > x.like_count || (tp[i - 1].like_count === x.like_count && tp[i - 1].id > x.id)),
    JSON.stringify(tp.map((x) => [x.id, x.like_count])),
  );
  t.check("trending posts all created in the last 7 days", tp.every((x) => Date.now() - Date.parse(x.created_at) < 7 * 86400000 + 120000), "old post present");
  const th: any[] = bodies["trending hashtags"]?.items ?? [];
  t.check("trending hashtags: 1..10 items", th.length >= 1 && th.length <= 10, `${th.length}`);
  t.check(
    "trending hashtags sorted by post_count desc, tag asc",
    th.every((x, i) => i === 0 || th[i - 1].post_count > x.post_count || (th[i - 1].post_count === x.post_count && th[i - 1].tag < x.tag)),
    JSON.stringify(th),
  );
  const st = bodies["stats"] ?? {};
  t.check("stats counts plausible (users ≥ 100, posts ≥ 1000)", st.users >= 100 && st.posts >= 1000, JSON.stringify(st));
});

group("users.read", async (t) => {
  const u = await mkUser("ur");
  const v = await mkUser("uv");
  let r = await get(`/api/users/by-username/${u.username.toUpperCase()}`, v.token);
  t.status("by-username (upper-case) → 200", r, 200);
  t.shape("by-username shape UserPublic", r.json, UserPublic);
  t.check("by-username finds the right user", r.json?.id === u.id, snip(r));
  t.err("by-username unknown → 404", await get(`/api/users/by-username/nosuch${RUN}`, v.token), 404, "not_found");
  for (const sub of ["posts", "followers", "following"]) {
    r = await get(`/api/users/${MISSING_ID}/${sub}`, v.token);
    t.check(`/api/users/{missing}/${sub} → 200 {items:[], next_cursor:null}`, r.status === 200 && stable(r.json) === stable({ items: [], next_cursor: null }), snip(r));
  }
  r = await get(`/api/users/${u.id}/relationship`, v.token);
  t.eq("relationship of strangers", r.json, { following: false, followed_by: false });
  r = await get(`/api/users/1/followers?limit=5`, v.token);
  t.shape("followers shape paged(UserSummary)", r.json, paged(UserSummary));
  let ids = idsOf(r);
  t.check("followers: 5 items, ids desc, next_cursor = last id", ids.length === 5 && ids.every((x, i) => i === 0 || ids[i - 1] > x) && r.json?.next_cursor === ids[4], snip(r));
  if (ids.length === 5) {
    const r2 = await get(`/api/users/1/followers?limit=5&before=${ids[4]}`, v.token);
    const ids2 = idsOf(r2);
    t.check("followers page 2 continues below cursor", ids2.length > 0 && ids2.every((x) => x < ids[4]), snip(r2));
  }
  r = await get(`/api/users/1/following?limit=3`, v.token);
  t.shape("following shape paged(UserSummary)", r.json, paged(UserSummary));
  ids = idsOf(r);
  t.check("following: ids desc", ids.length > 0 && ids.every((x, i) => i === 0 || ids[i - 1] > x), snip(r));
  r = await get(`/api/users/1/posts?limit=3`, v.token);
  t.shape("user posts shape paged(Post)", r.json, paged(PostS));
  t.check("user posts all by that user", (r.json?.items ?? []).length === 3 && r.json.items.every((p: any) => p.author?.id === 1), snip(r));
  r = await get(`/api/users/1/mutuals`, tokenFor(2));
  t.shape("mutuals shape {items: UserSummary[]}", r.json, itemsOf(UserSummary));
  r = await get(`/api/users/suggestions`, tokenFor(SEED_USER));
  t.shape("suggestions shape", r.json, itemsOf({ user: UserSummary, mutual_count: "int" }));
  const sg: any[] = r.json?.items ?? [];
  t.check(
    "suggestions ≤ 10, sorted mutual_count desc, id asc, not me",
    sg.length <= 10 && sg.every((x, i) => x.user.id !== 1 && (i === 0 || sg[i - 1].mutual_count > x.mutual_count || (sg[i - 1].mutual_count === x.mutual_count && sg[i - 1].user.id < x.user.id))),
    JSON.stringify(sg.map((x) => [x.user?.id, x.mutual_count])),
  );
});

group("follow", async (t) => {
  const a = await mkUser("fa");
  const b = await mkUser("fb");
  let r = await post(`/api/users/${b.id}/follow`, a.token);
  t.status("follow → 204", r, 204);
  t.check("204 has empty body", r.bytes.length === 0, `${r.bytes.length} bytes`);
  t.status("follow again (idempotent) → 204", await post(`/api/users/${b.id}/follow`, a.token), 204);
  r = await get(`/api/users/by-username/${b.username}`, a.token);
  t.check("followee follower_count = 1 after double follow", r.json?.follower_count === 1, snip(r));
  r = await get(`/api/users/by-username/${a.username}`, a.token);
  t.check("follower following_count = 1", r.json?.following_count === 1, snip(r));
  t.eq("relationship a→b", (await get(`/api/users/${b.id}/relationship`, a.token)).json, { following: true, followed_by: false });
  t.eq("relationship b→a", (await get(`/api/users/${a.id}/relationship`, b.token)).json, { following: false, followed_by: true });
  r = await get(`/api/users/${b.id}/followers`, a.token);
  t.eq("followers of b = [a] (UserSummary)", r.json, { items: [summary(a)], next_cursor: null });
  r = await get(`/api/users/${a.id}/following`, a.token);
  t.eq("following of a = [b]", r.json, { items: [summary(b)], next_cursor: null });
  r = await get(`/api/notifications`, b.token);
  const fn = (r.json?.items ?? []).filter((n: any) => n.type === "follow");
  t.check("exactly one follow notification (double follow)", fn.length === 1, snip(r));
  t.check("follow notification: actor a, post_id null, read false", fn[0]?.actor?.id === a.id && fn[0]?.post_id === null && fn[0]?.read === false, JSON.stringify(fn[0]));
  t.err("follow self → 400", await post(`/api/users/${a.id}/follow`, a.token), 400, "bad_request");
  t.err("follow missing user → 404", await post(`/api/users/${MISSING_ID}/follow`, a.token), 404, "not_found");
  t.status("unfollow → 204", await del(`/api/users/${b.id}/follow`, a.token), 204);
  t.status("unfollow again → 204", await del(`/api/users/${b.id}/follow`, a.token), 204);
  t.status("unfollow missing user → 204 (no existence check)", await del(`/api/users/${MISSING_ID}/follow`, a.token), 204);
  r = await get(`/api/users/by-username/${b.username}`, a.token);
  t.check("follower_count back to 0", r.json?.follower_count === 0, snip(r));
  t.eq("relationship after unfollow", (await get(`/api/users/${b.id}/relationship`, a.token)).json, { following: false, followed_by: false });
});

group("mutuals+suggestions", async (t) => {
  const a = await mkUser("ma");
  const b = await mkUser("mb");
  const c = await mkUser("mc");
  const d = await mkUser("md");
  must(await post(`/api/users/${b.id}/follow`, a.token), 204, "a→b");
  must(await post(`/api/users/${d.id}/follow`, a.token), 204, "a→d");
  must(await post(`/api/users/${c.id}/follow`, b.token), 204, "b→c");
  must(await post(`/api/users/${c.id}/follow`, d.token), 204, "d→c");
  must(await post(`/api/users/${a.id}/follow`, b.token), 204, "b→a");
  let r = await get(`/api/users/${c.id}/mutuals`, a.token);
  t.eq("mutuals(c) as a = [b, d] ordered by id", r.json, { items: [summary(b), summary(d)] });
  r = await get(`/api/users/suggestions`, a.token);
  t.eq("suggestions as a = [{user: c, mutual_count: 2}] (excludes me and already-followed)", r.json, { items: [{ user: summary(c), mutual_count: 2 }] });
  r = await get(`/api/users/suggestions`, c.token);
  t.eq("suggestions for a user who follows nobody = []", r.json, { items: [] });
});

group("posts", async (t) => {
  const a = await mkUser("pa");
  const b = await mkUser("pb");
  let r = await post("/api/posts", a.token, { body: "  hello world  " });
  t.status("create post → 201", r, 201);
  t.shape("create post shape Post", r.json, PostS);
  const p = r.json;
  if (!p?.id) throw new Error(`cannot continue without a post: ${snip(r)}`);
  t.eq(
    "new post fields (trimmed body, counters 0, nulls)",
    { body: p.body, updated_at: p.updated_at, media: p.media, lc: p.like_count, cc: p.comment_count, l: p.liked_by_me, bm: p.bookmarked_by_me, author: p.author },
    { body: "hello world", updated_at: null, media: null, lc: 0, cc: 0, l: false, bm: false, author: summary(a) },
  );
  t.check("created_at is recent", Math.abs(Date.parse(p.created_at) - Date.now()) < 300000, p.created_at);
  r = await get(`/api/posts/${p.id}`, b.token);
  t.status("GET /api/posts/{id} → 200", r, 200);
  t.shape("GET post shape Post", r.json, PostS);
  t.eq("GET post matches created post", r.json, p);
  t.err("GET missing post → 404", await get(`/api/posts/${MISSING_ID}`, b.token), 404, "not_found");
  r = await get(`/api/users/by-username/${a.username}`, a.token);
  t.check("post_count = 1 after create", r.json?.post_count === 1, snip(r));

  t.err("body '' → 400", await post("/api/posts", a.token, { body: "" }), 400, "bad_request");
  t.err("body blank → 400", await post("/api/posts", a.token, { body: "    " }), 400, "bad_request");
  t.err("body missing → 400", await post("/api/posts", a.token, {}), 400, "bad_request");
  t.err("body not a string → 400", await post("/api/posts", a.token, { body: 42 }), 400, "bad_request");
  t.err("body 501 chars → 400", await post("/api/posts", a.token, { body: "x".repeat(501) }), 400, "bad_request");
  t.err("body 501 code points (emoji) → 400", await post("/api/posts", a.token, { body: "😀".repeat(501) }), 400, "bad_request");
  t.err("media_id that does not exist → 400", await post("/api/posts", a.token, { body: "x", media_id: MISSING_ID }), 400, "bad_request");
  t.err("JSON body > 64 KiB → 413", await post("/api/posts", a.token, { body: "x".repeat(70000) }), 413, "payload_too_large");
  t.err("malformed JSON → 400", await req("POST", "/api/posts", { token: a.token, body: '{"body":', headers: { "Content-Type": "application/json" } }), 400, "bad_request");
  r = await post("/api/posts", a.token, { body: "x".repeat(500) });
  t.status("body 500 chars → 201", r, 201);
  r = await post("/api/posts", a.token, { body: "😀".repeat(500) });
  t.check("body 500 code points (emoji = 1000 UTF-16 units) → 201, stored unchanged", r.status === 201 && r.json?.body === "😀".repeat(500), snip(r));

  t.err("PATCH by non-owner → 403", await patch(`/api/posts/${p.id}`, b.token, { body: "hijack" }), 403, "forbidden");
  t.err("PATCH missing post → 404", await patch(`/api/posts/${MISSING_ID}`, a.token, { body: "x" }), 404, "not_found");
  t.err("PATCH with blank body → 400", await patch(`/api/posts/${p.id}`, a.token, { body: "  " }), 400, "bad_request");
  r = await patch(`/api/posts/${p.id}`, a.token, { body: "  edited  " });
  t.status("PATCH by owner → 200", r, 200);
  t.shape("PATCH shape Post", r.json, PostS);
  t.check("PATCH sets body (trimmed) and updated_at; keeps id/created_at", r.json?.body === "edited" && typeof r.json?.updated_at === "string" && r.json?.id === p.id && r.json?.created_at === p.created_at, snip(r));

  t.err("DELETE by non-owner → 403", await del(`/api/posts/${p.id}`, b.token), 403, "forbidden");
  t.err("DELETE missing → 404", await del(`/api/posts/${MISSING_ID}`, a.token), 404, "not_found");
  t.status("DELETE by owner → 204", await del(`/api/posts/${p.id}`, a.token), 204);
  t.err("GET deleted post → 404", await get(`/api/posts/${p.id}`, a.token), 404, "not_found");
  t.err("DELETE again → 404", await del(`/api/posts/${p.id}`, a.token), 404, "not_found");
  r = await get(`/api/users/by-username/${a.username}`, a.token);
  t.check("post_count = 2 (3 created, 1 deleted)", r.json?.post_count === 2, snip(r));
});

group("likes", async (t) => {
  const a = await mkUser("la");
  const b = await mkUser("lb");
  const p = await mkPost(a, "like me");
  let r = await post(`/api/posts/${p.id}/like`, b.token);
  t.status("like → 204", r, 204);
  t.status("like again (idempotent) → 204", await post(`/api/posts/${p.id}/like`, b.token), 204);
  r = await get(`/api/posts/${p.id}`, b.token);
  t.check("like_count = 1 and liked_by_me = true for liker", r.json?.like_count === 1 && r.json?.liked_by_me === true, snip(r));
  r = await get(`/api/posts/${p.id}`, a.token);
  t.check("liked_by_me = false for author", r.json?.like_count === 1 && r.json?.liked_by_me === false, snip(r));
  r = await get(`/api/posts/${p.id}/likes`, a.token);
  t.eq("GET /api/posts/{id}/likes = [liker]", r.json, { items: [summary(b)], next_cursor: null });
  r = await get(`/api/me/likes`, b.token);
  t.shape("GET /api/me/likes shape paged(Post)", r.json, paged(PostS));
  t.check("GET /api/me/likes = [post] with liked_by_me", stable(idsOf(r)) === stable([p.id]) && r.json.items[0].liked_by_me === true, snip(r));
  r = await get(`/api/notifications`, a.token);
  const ln = (r.json?.items ?? []).filter((n: any) => n.type === "like");
  t.check("exactly one like notification (actor b, post_id p)", ln.length === 1 && ln[0].actor?.id === b.id && ln[0].post_id === p.id, snip(r));
  t.status("unlike → 204", await del(`/api/posts/${p.id}/like`, b.token), 204);
  t.status("unlike again → 204", await del(`/api/posts/${p.id}/like`, b.token), 204);
  r = await get(`/api/posts/${p.id}`, b.token);
  t.check("like_count = 0 and liked_by_me = false after unlike", r.json?.like_count === 0 && r.json?.liked_by_me === false, snip(r));
  r = await get(`/api/me/likes`, b.token);
  t.eq("GET /api/me/likes empty after unlike", r.json, { items: [], next_cursor: null });
  t.err("like missing post → 404", await post(`/api/posts/${MISSING_ID}/like`, b.token), 404, "not_found");
  t.status("unlike missing post → 204", await del(`/api/posts/${MISSING_ID}/like`, b.token), 204);
});

group("bookmarks", async (t) => {
  const a = await mkUser("ba");
  const b = await mkUser("bb");
  const p = await mkPost(a, "bookmark me");
  t.status("bookmark → 204", await post(`/api/posts/${p.id}/bookmark`, b.token), 204);
  t.status("bookmark again (idempotent) → 204", await post(`/api/posts/${p.id}/bookmark`, b.token), 204);
  let r = await get(`/api/posts/${p.id}`, b.token);
  t.check("bookmarked_by_me = true for b", r.json?.bookmarked_by_me === true, snip(r));
  r = await get(`/api/posts/${p.id}`, a.token);
  t.check("bookmarked_by_me = false for a", r.json?.bookmarked_by_me === false, snip(r));
  r = await get(`/api/me/bookmarks`, b.token);
  t.shape("GET /api/me/bookmarks shape paged(Post)", r.json, paged(PostS));
  t.check("GET /api/me/bookmarks = [post]", stable(idsOf(r)) === stable([p.id]) && r.json.items[0].bookmarked_by_me === true, snip(r));
  t.status("unbookmark → 204", await del(`/api/posts/${p.id}/bookmark`, b.token), 204);
  t.status("unbookmark again → 204", await del(`/api/posts/${p.id}/bookmark`, b.token), 204);
  r = await get(`/api/me/bookmarks`, b.token);
  t.eq("GET /api/me/bookmarks empty after unbookmark", r.json, { items: [], next_cursor: null });
  t.err("bookmark missing post → 404", await post(`/api/posts/${MISSING_ID}/bookmark`, b.token), 404, "not_found");
  t.status("unbookmark missing post → 204", await del(`/api/posts/${MISSING_ID}/bookmark`, b.token), 204);
});

group("comments", async (t) => {
  const a = await mkUser("ca");
  const b = await mkUser("cb");
  const c = await mkUser("cc");
  const p = await mkPost(a, "comment here");
  let r = await post(`/api/posts/${p.id}/comments`, b.token, { body: "  Nice!  " });
  t.status("create comment → 201", r, 201);
  t.shape("Comment shape", r.json, CommentS);
  const c1 = r.json;
  if (!c1?.id) throw new Error(`cannot continue: ${snip(r)}`);
  t.eq("comment fields", { post_id: c1.post_id, body: c1.body, author: c1.author }, { post_id: p.id, body: "Nice!", author: summary(b) });
  r = await get(`/api/posts/${p.id}`, a.token);
  t.check("comment_count = 1", r.json?.comment_count === 1, snip(r));
  const c2 = (must(await post(`/api/posts/${p.id}/comments`, a.token, { body: "own comment" }), 201, "comment 2")).json;
  r = await get(`/api/posts/${p.id}/comments`, c.token);
  t.shape("list comments shape paged(Comment)", r.json, paged(CommentS));
  t.eq("list comments ids desc", idsOf(r), [c2.id, c1.id]);
  r = await get(`/api/posts/${p.id}/comments?limit=1`, c.token);
  t.check("comments limit=1 → next_cursor = id", stable(idsOf(r)) === stable([c2.id]) && r.json?.next_cursor === c2.id, snip(r));
  r = await get(`/api/posts/${p.id}/comments?before=${c2.id}`, c.token);
  t.check("comments before=cursor → older ones", stable(idsOf(r)) === stable([c1.id]) && r.json?.next_cursor === null, snip(r));
  r = await get(`/api/notifications`, a.token);
  const cn = (r.json?.items ?? []).filter((n: any) => n.type === "comment");
  t.check("one comment notification for author (own comment creates none)", cn.length === 1 && cn[0].actor?.id === b.id && cn[0].post_id === p.id, snip(r));
  t.err("comment '' → 400", await post(`/api/posts/${p.id}/comments`, b.token, { body: "" }), 400, "bad_request");
  t.err("comment 301 chars → 400", await post(`/api/posts/${p.id}/comments`, b.token, { body: "x".repeat(301) }), 400, "bad_request");
  t.err("comment missing body → 400", await post(`/api/posts/${p.id}/comments`, b.token, {}), 400, "bad_request");
  t.status("comment 300 chars → 201", await post(`/api/posts/${p.id}/comments`, b.token, { body: "y".repeat(300) }), 201);
  t.err("comment on missing post → 404", await post(`/api/posts/${MISSING_ID}/comments`, b.token, { body: "hi" }), 404, "not_found");
  const c3 = (must(await post(`/api/posts/${p.id}/comments`, b.token, { body: "to delete" }), 201, "comment 3")).json;
  t.err("delete comment by third user → 403", await del(`/api/comments/${c1.id}`, c.token), 403, "forbidden");
  t.status("delete comment by post author → 204", await del(`/api/comments/${c1.id}`, a.token), 204);
  t.status("delete comment by comment author → 204", await del(`/api/comments/${c3.id}`, b.token), 204);
  t.err("delete deleted comment → 404", await del(`/api/comments/${c1.id}`, a.token), 404, "not_found");
  t.err("delete missing comment → 404", await del(`/api/comments/${MISSING_ID}`, a.token), 404, "not_found");
  r = await get(`/api/posts/${p.id}`, a.token);
  t.check("comment_count = 2 (4 created, 2 deleted)", r.json?.comment_count === 2, snip(r));
});

group("feeds", async (t) => {
  const a = await mkUser("ea");
  const b = await mkUser("eb");
  const c = await mkUser("ec");
  must(await post(`/api/users/${b.id}/follow`, a.token), 204, "a follows b");
  const pb = await mkPost(b, "from b");
  const pc = await mkPost(c, "from c");
  const pa = await mkPost(a, "from a");
  let r = await get(`/api/feed`, a.token);
  t.status("home feed → 200", r, 200);
  t.shape("home feed shape paged(Post)", r.json, paged(PostS));
  t.eq("home feed = my posts + followed users' posts, newest first", idsOf(r), [pa.id, pb.id]);
  t.check("home feed excludes unfollowed user", !idsOf(r).includes(pc.id), "");
  r = await get(`/api/feed?limit=1`, a.token);
  t.check("home feed limit=1 → next_cursor", stable(idsOf(r)) === stable([pa.id]) && r.json?.next_cursor === pa.id, snip(r));
  r = await get(`/api/feed/global?before=${pa.id + 1}&limit=3`, c.token);
  t.shape("global feed shape paged(Post)", r.json, paged(PostS));
  t.check("global feed before=newest+1 starts with newest post", idsOf(r)[0] === pa.id, snip(r));
  r = await get(`/api/feed/global`, c.token);
  const ids = idsOf(r);
  t.check("global feed default page: 20 items, ids strictly desc, next_cursor = last id", ids.length === 20 && ids.every((x, i) => i === 0 || ids[i - 1] > x) && r.json?.next_cursor === ids[19], snip(r));
});

group("pagination", async (t) => {
  const u = await mkUser("pg");
  const created: number[] = [];
  for (let i = 0; i < 5; i++) created.push((await mkPost(u, `page post ${i}`)).id);
  const d = [...created].reverse();
  const base = `/api/users/${u.id}/posts`;
  let r = await get(`${base}?limit=2`, u.token);
  t.eq("limit=2 → first 2, next_cursor = 2nd id", { ids: idsOf(r), c: r.json?.next_cursor }, { ids: d.slice(0, 2), c: d[1] });
  r = await get(`${base}?limit=2&before=${d[1]}`, u.token);
  t.eq("before=cursor → next 2", { ids: idsOf(r), c: r.json?.next_cursor }, { ids: d.slice(2, 4), c: d[3] });
  r = await get(`${base}?limit=2&before=${d[3]}`, u.token);
  t.eq("last page → 1 item, next_cursor null", { ids: idsOf(r), c: r.json?.next_cursor }, { ids: d.slice(4), c: null });
  r = await get(`${base}?limit=5`, u.token);
  t.eq("items.length == limit → next_cursor = last id", { ids: idsOf(r), c: r.json?.next_cursor }, { ids: d, c: d[4] });
  r = await get(base, u.token);
  t.eq("default limit (20) → all 5, next_cursor null", { ids: idsOf(r), c: r.json?.next_cursor }, { ids: d, c: null });
  r = await get(`/api/feed/global?limit=100`, u.token);
  t.check("limit=100 → 100 items", idsOf(r).length === 100, snip(r));
  for (const q of ["limit=0", "limit=101", "limit=abc", "limit=-1", "limit=1.5", "before=0", "before=-5", "before=abc", "before=1.5"])
    t.err(`global feed ?${q} → 400`, await get(`/api/feed/global?${q}`, u.token), 400, "bad_request");
  const others = [
    "/api/feed", "/api/me/bookmarks", "/api/me/likes", `/api/users/1/posts`, "/api/users/1/followers", "/api/users/1/following",
    "/api/posts/1/likes", "/api/posts/1/comments", "/api/search/posts?q=coffee&x=1", "/api/hashtags/tag1/posts",
    "/api/notifications", "/api/conversations/1/messages",
  ];
  for (const p of others) {
    const sep = p.includes("?") ? "&" : "?";
    t.err(`${p.split("?")[0]} ?limit=0 → 400`, await get(`${p}${sep}limit=0`, u.token), 400, "bad_request");
  }
});

group("hashtags", async (t) => {
  const a = await mkUser("ha");
  seq++;
  const b = `h${RUN}${seq}`;
  const p1 = await mkPost(a, `Tags #${b}X and #${b}x and #${b.toUpperCase()}Y!`);
  let r = await get(`/api/hashtags/${b}x/posts`, a.token);
  t.status("GET /api/hashtags/{tag}/posts → 200", r, 200);
  t.shape("hashtag posts shape paged(Post)", r.json, paged(PostS));
  t.eq("tag is lower-cased and deduped (#X/#x → x)", idsOf(r), [p1.id]);
  r = await get(`/api/hashtags/${b.toUpperCase()}X/posts`, a.token);
  t.eq("path tag is lower-cased", idsOf(r), [p1.id]);
  r = await get(`/api/hashtags/${b}y/posts`, a.token);
  t.eq("second tag indexed", idsOf(r), [p1.id]);
  const letters = "abcdefghijkl".split("");
  const p2 = await mkPost(a, letters.slice().reverse().map((l) => `#${b}_${l}`).join(" "));
  const has = async (tag: string) => idsOf(await get(`/api/hashtags/${tag}/posts`, a.token)).includes(p2.id);
  t.check("12 tags: first 10 after ascending sort are kept (_a.._j)", (await has(`${b}_a`)) && (await has(`${b}_j`)), "missing _a or _j");
  t.check("12 tags: _k and _l (11th, 12th after sort) dropped", !(await has(`${b}_k`)) && !(await has(`${b}_l`)), "_k or _l present");
  must(await patch(`/api/posts/${p1.id}`, a.token, { body: `now #${b}Z only` }), 200, "patch post tags");
  t.eq("PATCH re-parses hashtags: old tag no longer lists post", idsOf(await get(`/api/hashtags/${b}x/posts`, a.token)), []);
  t.eq("PATCH re-parses hashtags: new tag lists post", idsOf(await get(`/api/hashtags/${b}z/posts`, a.token)), [p1.id]);
  t.eq("unknown tag → empty page", (await get(`/api/hashtags/zz${RUN}none/posts`, a.token)).json, { items: [], next_cursor: null });
  t.err("invalid tag 'a-b' → 400", await get(`/api/hashtags/a-b/posts`, a.token), 400, "bad_request");
  t.err("tag 51 chars → 400", await get(`/api/hashtags/${"t".repeat(51)}/posts`, a.token), 400, "bad_request");
  r = await get(`/api/hashtags/tag1/posts?limit=5`, a.token);
  t.check("seeded tag1 has posts, ids desc", idsOf(r).length === 5 && idsOf(r).every((x, i, s) => i === 0 || s[i - 1] > x), snip(r));
});

group("stats.user", async (t) => {
  const a = await mkUser("sa");
  const b = await mkUser("sb");
  seq++;
  const g = `s${RUN}${seq}`;
  const p1 = await mkPost(a, `one #${g}b #${g}B #${g}a`);
  const p2 = await mkPost(a, `two #${g}b`);
  must(await post(`/api/posts/${p1.id}/like`, b.token), 204, "like");
  must(await post(`/api/posts/${p2.id}/comments`, b.token, { body: "c" }), 201, "comment");
  must(await post(`/api/users/${a.id}/follow`, b.token), 204, "follow");
  const r = await get(`/api/users/${a.id}/stats`, b.token);
  t.status("GET /api/users/{id}/stats → 200", r, 200);
  t.check("first call X-Cache: MISS", xc(r) === "MISS", `X-Cache=${xc(r)}`);
  t.shape("stats shape", r.json, UserStatsS);
  t.eq("stats values (top_hashtags lower-cased, deduped per post, count desc, tag asc)", r.json, {
    user_id: a.id, posts: 2, followers: 1, following: 0, likes_received: 1, comments_received: 1,
    top_hashtags: [{ tag: `${g}b`, count: 2 }, { tag: `${g}a`, count: 1 }],
  });
  const r2 = await get(`/api/users/${a.id}/stats`, b.token);
  t.check("second call X-Cache: HIT, identical body", xc(r2) === "HIT" && r2.text === r.text, `X-Cache=${xc(r2)}`);
  t.err("stats of missing user → 404", await get(`/api/users/${MISSING_ID}/stats`, b.token), 404, "not_found");
});

group("search", async (t) => {
  const a = await mkUser("sr");
  const word = "zq" + randLetters(10);
  const p = await mkPost(a, `Searching for ${word} today`);
  let r = await get(`/api/search/posts?q=${word}`, a.token);
  t.status("search posts → 200", r, 200);
  t.shape("search posts shape paged(Post)", r.json, paged(PostS));
  t.eq("search finds the post with a unique word", idsOf(r), [p.id]);
  r = await get(`/api/search/posts?q=${encodeURIComponent(word.toUpperCase() + " today")}`, a.token);
  t.eq("search is plainto_tsquery (case-insensitive, multi-word AND)", idsOf(r), [p.id]);
  r = await get(`/api/search/posts?q=coffee&limit=5`, a.token);
  t.check("seeded word 'coffee' → 5 results, ids desc", idsOf(r).length === 5 && idsOf(r).every((x, i, s) => i === 0 || s[i - 1] > x), snip(r));
  t.status("q of 100 chars → 200", await get(`/api/search/posts?q=${"a".repeat(100)}`, a.token), 200);
  t.err("q missing → 400", await get(`/api/search/posts`, a.token), 400, "bad_request");
  t.err("q empty → 400", await get(`/api/search/posts?q=`, a.token), 400, "bad_request");
  t.err("q 101 chars → 400", await get(`/api/search/posts?q=${"a".repeat(101)}`, a.token), 400, "bad_request");

  const pre = `lk${RUN}`;
  const u1 = await mkUser("", `${pre}a1`);
  const u2 = await mkUser("", `${pre}_1`);
  r = await get(`/api/search/users?q=${pre.toUpperCase()}`, a.token);
  t.status("search users → 200", r, 200);
  t.shape("search users shape {items: UserSummary[]}", r.json, itemsOf(UserSummary));
  t.eq("prefix search (case-insensitive), ordered by lower(username)", r.json?.items?.map((x: any) => x.username), [u2.username, u1.username].sort((x, y) => (x.toLowerCase() < y.toLowerCase() ? -1 : 1)));
  r = await get(`/api/search/users?q=${pre}_1`, a.token);
  t.eq("'_' in q is a literal (LIKE escaped)", r.json?.items?.map((x: any) => x.username), [u2.username]);
  r = await get(`/api/search/users?q=user`, a.token);
  t.check("max 20 results, all prefix matches", (r.json?.items ?? []).length === 20 && r.json.items.every((x: any) => x.username.toLowerCase().startsWith("user")), snip(r));
  t.err("q 'a-b' → 400", await get(`/api/search/users?q=a-b`, a.token), 400, "bad_request");
  t.err("q missing → 400", await get(`/api/search/users`, a.token), 400, "bad_request");
  t.err("q 31 chars → 400", await get(`/api/search/users?q=${"a".repeat(31)}`, a.token), 400, "bad_request");
});

group("notifications", async (t) => {
  const a = await mkUser("na");
  const b = await mkUser("nb");
  const p = await mkPost(a, "notify me");
  must(await post(`/api/posts/${p.id}/like`, b.token), 204, "like");
  must(await post(`/api/posts/${p.id}/comments`, b.token, { body: "hey" }), 201, "comment");
  must(await post(`/api/users/${a.id}/follow`, b.token), 204, "follow");
  let r = await get(`/api/notifications`, a.token);
  t.status("GET /api/notifications → 200", r, 200);
  t.shape("notifications shape paged(Notification)", r.json, paged(NotificationS));
  const items: any[] = r.json?.items ?? [];
  t.eq(
    "notifications newest first: follow, comment, like",
    items.map((n) => [n.type, n.actor?.id, n.post_id, n.read]),
    [["follow", b.id, null, false], ["comment", b.id, p.id, false], ["like", b.id, p.id, false]],
  );
  t.eq("actor is a UserSummary", items[0]?.actor, summary(b));
  t.eq("unread-count = 3", (await get(`/api/notifications/unread-count`, a.token)).json, { count: 3 });
  r = await get(`/api/notifications?limit=1`, a.token);
  t.check("limit=1 → next_cursor = id", idsOf(r).length === 1 && r.json?.next_cursor === idsOf(r)[0], snip(r));
  const r2 = await get(`/api/notifications?before=${r.json?.next_cursor}`, a.token);
  t.check("before=cursor → remaining 2", idsOf(r2).length === 2 && r2.json?.next_cursor === null, snip(r2));
  must(await post(`/api/posts/${p.id}/like`, a.token), 204, "self like");
  must(await post(`/api/posts/${p.id}/comments`, a.token, { body: "self" }), 201, "self comment");
  t.eq("own like/comment create no notification", (await get(`/api/notifications/unread-count`, a.token)).json, { count: 3 });
  t.status("read-all → 204", await post(`/api/notifications/read-all`, a.token), 204);
  t.eq("unread-count = 0 after read-all", (await get(`/api/notifications/unread-count`, a.token)).json, { count: 0 });
  r = await get(`/api/notifications`, a.token);
  t.check("all notifications read = true", (r.json?.items ?? []).length === 3 && r.json.items.every((n: any) => n.read === true), snip(r));
  must(await post(`/api/posts/${p.id}/like`, b.token), 204, "like again");
  t.eq("repeated like creates no notification", (await get(`/api/notifications/unread-count`, a.token)).json, { count: 0 });
});

group("messages", async (t) => {
  const a = await mkUser("xa");
  const b = await mkUser("xb");
  const c = await mkUser("xc");
  let r = await post(`/api/conversations/${b.id}/messages`, a.token, { body: "  Hey!  " });
  t.status("send message → 201", r, 201);
  t.shape("Message shape", r.json, MessageS);
  const m1 = r.json;
  if (!m1?.id) throw new Error(`cannot continue: ${snip(r)}`);
  t.eq("message fields (trimmed, read_at null)", { s: m1.sender_id, r: m1.recipient_id, b: m1.body, ra: m1.read_at }, { s: a.id, r: b.id, b: "Hey!", ra: null });
  const m2 = must(await post(`/api/conversations/${a.id}/messages`, b.token, { body: "Hi back" }), 201, "m2").json;
  const m3 = must(await post(`/api/conversations/${b.id}/messages`, a.token, { body: "Third" }), 201, "m3").json;
  r = await get(`/api/conversations`, b.token);
  t.status("GET /api/conversations → 200", r, 200);
  t.shape("conversations shape", r.json, itemsOf({ user: UserSummary, last_message: MessageS, unread_count: "int" }));
  t.eq("b's conversations: [a] with last message m3, unread 2", r.json?.items?.map((x: any) => [x.user?.id, x.last_message?.id, x.unread_count]), [[a.id, m3.id, 2]]);
  r = await get(`/api/conversations`, a.token);
  t.eq("a's conversations: [b] unread 1", r.json?.items?.map((x: any) => [x.user?.id, x.last_message?.id, x.unread_count]), [[b.id, m3.id, 1]]);
  r = await get(`/api/conversations/${a.id}/messages`, b.token);
  t.shape("thread shape paged(Message)", r.json, paged(MessageS));
  t.eq("thread newest first", idsOf(r), [m3.id, m2.id, m1.id]);
  r = await get(`/api/conversations/${a.id}/messages?limit=2`, b.token);
  t.check("thread limit=2 → next_cursor = m2", r.json?.next_cursor === m2.id, snip(r));
  r = await get(`/api/conversations/${a.id}/messages?before=${m2.id}`, b.token);
  t.eq("thread before=cursor", idsOf(r), [m1.id]);
  t.status("mark read → 204", await post(`/api/conversations/${a.id}/read`, b.token), 204);
  r = await get(`/api/conversations`, b.token);
  t.check("unread_count 0 after read", r.json?.items?.[0]?.unread_count === 0, snip(r));
  r = await get(`/api/conversations/${b.id}/messages`, a.token);
  const byId = Object.fromEntries((r.json?.items ?? []).map((m: any) => [m.id, m]));
  t.check("read sets read_at only on messages to me", typeof byId[m1.id]?.read_at === "string" && typeof byId[m3.id]?.read_at === "string" && byId[m2.id]?.read_at === null, snip(r));
  must(await post(`/api/conversations/${b.id}/messages`, c.token, { body: "from c" }), 201, "c→b");
  r = await get(`/api/conversations`, b.token);
  t.eq("newest conversation first", r.json?.items?.map((x: any) => x.user?.id), [c.id, a.id]);
  t.err("message to self → 400", await post(`/api/conversations/${a.id}/messages`, a.token, { body: "me" }), 400, "bad_request");
  t.err("empty message → 400", await post(`/api/conversations/${b.id}/messages`, a.token, { body: "  " }), 400, "bad_request");
  t.err("1001 chars → 400", await post(`/api/conversations/${b.id}/messages`, a.token, { body: "x".repeat(1001) }), 400, "bad_request");
  t.status("1000 chars → 201", await post(`/api/conversations/${b.id}/messages`, a.token, { body: "x".repeat(1000) }), 201);
  t.err("message to missing user → 404", await post(`/api/conversations/${MISSING_ID}/messages`, a.token, { body: "hi" }), 404, "not_found");
});

group("media", async (t) => {
  const a = await mkUser("ma");
  const b = await mkUser("mb");
  const jpg = await makeJpeg(800, 600);
  let r = await upload("/api/media", a.token, jpg, { filename: "photo.png", type: "image/png" });
  t.status("upload JPEG (client says image/png) → 201", r, 201);
  t.shape("Media shape", r.json, MediaS);
  const m = r.json;
  if (!m?.id) throw new Error(`cannot continue: ${snip(r)}`);
  t.eq(
    "media fields (type from magic bytes, original dims/size, urls)",
    { w: m.width, h: m.height, ct: m.content_type, size: m.size, url: m.url, thumb: m.thumb_url },
    { w: 800, h: 600, ct: "image/jpeg", size: jpg.length, url: `/api/media/${m.id}/raw`, thumb: `/api/media/${m.id}/thumb` },
  );
  r = await get(`/api/media/${m.id}`, b.token);
  t.eq("GET /api/media/{id} = upload response", r.json, m);
  r = await get(`/api/media/${m.id}/raw`);
  t.check("raw (public) → 200 image/jpeg, bytes identical", r.status === 200 && ctype(r) === "image/jpeg" && sha(r.bytes) === sha(jpg), `${snip(r)} ct=${ctype(r)}`);
  r = await get(`/api/media/${m.id}/thumb`);
  let dm = await dims(r.bytes);
  t.check("thumb (public) → 200 image/jpeg", r.status === 200 && ctype(r) === "image/jpeg" && isJpeg(r.bytes), `${snip(r)}`);
  t.eq("thumb of 800×600 = 320×240 JPEG", dm, { w: 320, h: 240, format: "jpeg" });

  const png = await solidPng(200, 100, { r: 255, g: 0, b: 0, alpha: 0 }, 4);
  r = await upload("/api/media", a.token, png, { filename: "x.jpg", type: "image/jpeg" });
  t.check("upload transparent PNG → 201 image/png 200×100", r.status === 201 && r.json?.content_type === "image/png" && r.json?.width === 200 && r.json?.height === 100 && r.json?.size === png.length, snip(r));
  if (r.json?.id) {
    const id = r.json.id;
    const raw = await get(`/api/media/${id}/raw`);
    t.check("PNG raw → image/png, bytes identical", ctype(raw) === "image/png" && sha(raw.bytes) === sha(png), snip(raw));
    const th = await get(`/api/media/${id}/thumb`);
    dm = await dims(th.bytes);
    t.eq("PNG thumb is JPEG 200×100 (never upscale)", { ct: ctype(th), ...dm }, { ct: "image/jpeg", w: 200, h: 100, format: "jpeg" });
    try {
      const d = await decode(th.bytes);
      let min = 255;
      for (let i = 0; i < d.data.length; i++) min = Math.min(min, d.data[i]);
      t.check("transparent PNG composited on white (all thumb pixels ≥ 240)", min >= 240, `min channel value ${min}`);
    } catch (e) {
      t.check("transparent PNG composited on white", false, (e as Error).message);
    }
  }
  r = await upload("/api/media", a.token, await makeJpeg(300, 900));
  if (r.json?.id) {
    dm = await dims((await get(`/api/media/${r.json.id}/thumb`)).bytes);
    t.check("thumb of 300×900 = 106|107×320 (keeps aspect ratio)", (dm.w === 106 || dm.w === 107) && dm.h === 320, JSON.stringify(dm));
  } else t.check("upload 300×900 JPEG", false, snip(r));

  r = await post("/api/posts", a.token, { body: "with media", media_id: m.id });
  t.check("post with my media_id → 201, media = MediaSummary", r.status === 201 && stable(r.json?.media) === stable({ id: m.id, url: m.url, thumb_url: m.thumb_url, width: 800, height: 600 }), snip(r));
  t.err("post with another user's media_id → 400", await post("/api/posts", b.token, { body: "steal", media_id: m.id }), 400, "bad_request");

  t.err("upload without file part → 400", await upload("/api/media", a.token, null), 400, "bad_request");
  t.err("upload GIF → 415", await upload("/api/media", a.token, GIF_1x1, { filename: "a.gif", type: "image/gif" }), 415, "unsupported_media_type");
  t.err("upload text (named .jpg) → 415", await upload("/api/media", a.token, Buffer.from("hello, I am not an image".repeat(10)), { filename: "a.jpg", type: "image/jpeg" }), 415, "unsupported_media_type");
  t.err("upload PNG 5000×10 → 400 (dimension guard)", await upload("/api/media", a.token, await solidPng(5000, 10, { r: 1, g: 2, b: 3 })), 400, "bad_request");
  t.err("upload corrupt JPEG (magic + junk) → 400", await upload("/api/media", a.token, Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), randomBytes(2000)])), 400, "bad_request");
  t.err("upload corrupt PNG (signature + junk) → 400", await upload("/api/media", a.token, Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), randomBytes(2000)])), 400, "bad_request");
  const exact = Buffer.concat([jpg, Buffer.alloc(FIVE_MIB - jpg.length)]);
  t.err("upload 5 MiB + 1 byte → 413", await upload("/api/media", a.token, Buffer.concat([exact, Buffer.from([0])])), 413, "payload_too_large");
  r = await upload("/api/media", a.token, exact);
  t.check("upload exactly 5 MiB (valid JPEG + trailing padding) → 201", r.status === 201 && r.json?.size === FIVE_MIB, snip(r));
  t.err("upload without token → 401", await upload("/api/media", null, jpg), 401, "unauthorized");
  t.err("GET /api/media/{missing} → 404", await get(`/api/media/${MISSING_ID}`, a.token), 404, "not_found");
  t.err("raw of missing media → 404", await get(`/api/media/${MISSING_ID}/raw`), 404, "not_found");
  t.err("thumb of missing media → 404", await get(`/api/media/${MISSING_ID}/thumb`), 404, "not_found");
});

group("avatar", async (t) => {
  const a = await mkUser("av");
  const v = await mkUser("aw");
  t.err("avatar of user without avatar → 404", await get(`/api/users/${a.id}/avatar`), 404, "not_found");
  await get(`/api/users/${a.id}`, v.token);
  const warm = await get(`/api/users/${a.id}`, v.token);
  t.check("cache warm (HIT) before upload", xc(warm) === "HIT", `X-Cache=${xc(warm)}`);
  // 300×100: red | green | blue thirds → center crop keeps only green
  const img = await makeJpeg(300, 100, (x) => (x < 100 ? [220, 20, 20] : x < 200 ? [20, 200, 20] : [20, 20, 220]), 95);
  let r = await upload("/api/me/avatar", a.token, img, { filename: "me.jpg", type: "image/jpeg" });
  t.status("POST /api/me/avatar → 200", r, 200);
  t.shape("avatar response shape Me", r.json, MeS);
  t.check("avatar_url = /api/users/{id}/avatar", r.json?.avatar_url === `/api/users/${a.id}/avatar`, snip(r));
  r = await get(`/api/users/${a.id}`, v.token);
  t.check("avatar upload invalidates cache:user:{id} (MISS + avatar_url)", xc(r) === "MISS" && r.json?.avatar_url === `/api/users/${a.id}/avatar`, `X-Cache=${xc(r)} ${snip(r)}`);
  r = await get(`/api/users/${a.id}/avatar`);
  t.check("GET avatar (public) → 200 image/jpeg", r.status === 200 && ctype(r) === "image/jpeg" && isJpeg(r.bytes), snip(r));
  t.eq("avatar is 128×128 JPEG", await dims(r.bytes), { w: 128, h: 128, format: "jpeg" });
  try {
    const d = await decode(r.bytes);
    const px = (x: number, y: number) => Array.from(d.data.subarray((y * d.w + x) * d.ch, (y * d.w + x) * d.ch + 3));
    const green = (p: number[]) => p[1] > 150 && p[0] < 90 && p[2] < 90;
    const samples = [px(64, 64), px(14, 64), px(113, 64), px(64, 10), px(64, 117)];
    t.check("center-crop to square (only the green middle third remains)", samples.every(green), JSON.stringify(samples));
  } catch (e) {
    t.check("avatar decodes", false, (e as Error).message);
  }
  r = await upload("/api/me/avatar", a.token, await solidPng(64, 64, { r: 20, g: 20, b: 230 }));
  t.status("re-upload PNG avatar → 200", r, 200);
  r = await get(`/api/users/${a.id}/avatar`);
  try {
    const d = await decode(r.bytes);
    const p = Array.from(d.data.subarray((64 * d.w + 64) * d.ch, (64 * d.w + 64) * d.ch + 3));
    t.check("avatar overwritten (now blue, upscaled to 128×128)", d.w === 128 && d.h === 128 && p[2] > 180 && p[0] < 70, JSON.stringify({ w: d.w, h: d.h, p }));
  } catch (e) {
    t.check("avatar overwritten", false, `${(e as Error).message} ${snip(r)}`);
  }
  t.err("avatar upload GIF → 415", await upload("/api/me/avatar", a.token, GIF_1x1), 415, "unsupported_media_type");
  t.err("avatar upload without file → 400", await upload("/api/me/avatar", a.token, null), 400, "bad_request");
  t.err("avatar upload PNG 10×5000 → 400", await upload("/api/me/avatar", a.token, await solidPng(10, 5000, { r: 1, g: 1, b: 1 })), 400, "bad_request");
  t.err("avatar of missing user → 404", await get(`/api/users/${MISSING_ID}/avatar`), 404, "not_found");
});

group("identicon", async (t) => {
  seq++;
  const u = await mkUser("", `Ct${RUN}MixCase${seq}`);
  for (const [label, id, uname] of [["fresh mixed-case user", u.id, u.username], ["seeded user1", 1, "user1"]] as [string, number, string][]) {
    const r = await get(`/api/users/${id}/identicon.png`);
    t.status(`${label}: 200 without token`, r, 200);
    t.check(`${label}: Content-Type image/png`, ctype(r) === "image/png", `${r.headers.get("content-type")}`);
    const cc = (r.headers.get("cache-control") ?? "").replace(/\s+/g, "").toLowerCase();
    t.check(`${label}: Cache-Control public, max-age=86400`, cc === "public,max-age=86400", `cache-control=${r.headers.get("cache-control")}`);
    const ih = pngIhdr(r.bytes);
    t.check(`${label}: PNG 250×250, 8-bit RGB or RGBA`, !!ih && ih.w === 250 && ih.h === 250 && ih.depth === 8 && (ih.colorType === 2 || ih.colorType === 6), JSON.stringify(ih));
    const diff = await comparePng(r.bytes, identiconExpected(uname), 250, 250);
    t.check(`${label}: pixel-exact (SPEC §7.3, sha256(lower(username)))`, diff === "", diff);
  }
  t.err("identicon of missing user → 404", await get(`/api/users/${MISSING_ID}/identicon.png`), 404, "not_found");
});

group("activity", async (t) => {
  const u = await mkUser("ac");
  let r = await get(`/api/users/${u.id}/activity.png`, u.token);
  t.status("activity.png → 200", r, 200);
  t.check("Content-Type image/png", ctype(r) === "image/png", `${r.headers.get("content-type")}`);
  const cc = (r.headers.get("cache-control") ?? "").replace(/\s+/g, "").toLowerCase();
  t.check("Cache-Control private, max-age=60", cc === "private,max-age=60", `cache-control=${r.headers.get("cache-control")}`);
  const ih = pngIhdr(r.bytes);
  t.check("PNG 600×200, 8-bit RGB or RGBA", !!ih && ih.w === 600 && ih.h === 200 && ih.depth === 8 && (ih.colorType === 2 || ih.colorType === 6), JSON.stringify(ih));
  let diff = await comparePng(r.bytes, activityExpected(new Array(30).fill(0)), 600, 200);
  t.check("user without posts: pixel-exact empty chart (axis only)", diff === "", diff);

  const posts = [await mkPost(u, "a1"), await mkPost(u, "a2"), await mkPost(u, "a3")];
  r = await get(`/api/users/${u.id}/activity.png`, u.token);
  const today = serverNow(r);
  const counts = new Array(30).fill(0);
  for (const p of posts) {
    const i = activityIndex(p.created_at, today);
    if (i >= 0) counts[i]++;
  }
  diff = await comparePng(r.bytes, activityExpected(counts), 600, 200);
  t.check("3 posts today: pixel-exact (bar 29 full height)", diff === "", `${diff}; counts=${counts.join(",")}`);

  // seeded user: compute the 30 daily counts through the API, then compare pixels
  const sid = SEED_ACTIVITY_USER;
  const sr = await get(`/api/users/${sid}/activity.png`, u.token);
  const sToday = serverNow(sr);
  const sc = new Array(30).fill(0);
  let before: number | null = null;
  let pages = 0;
  let total = 0;
  for (; pages < 50; pages++) {
    const pr = await get(`/api/users/${sid}/posts?limit=100${before ? `&before=${before}` : ""}`, u.token);
    if (pr.status !== 200) throw new Error(`cannot page seeded posts: ${snip(pr)}`);
    let old = false;
    for (const p of pr.json.items) {
      const i = activityIndex(p.created_at, sToday);
      if (i >= 0) {
        sc[i]++;
        total++;
      } else if (Date.parse(p.created_at) < sToday.getTime()) old = true;
    }
    before = pr.json.next_cursor;
    if (!before || old) break;
  }
  diff = await comparePng(sr.bytes, activityExpected(sc), 600, 200);
  t.check(`seeded user ${sid} (${total} posts in window): pixel-exact vs counts from API`, sr.status === 200 && diff === "", `${diff || snip(sr)}; counts=${sc.join(",")}`);
  t.err("activity without token → 401", await get(`/api/users/${u.id}/activity.png`), 401, "unauthorized");
  t.err("activity of missing user → 404", await get(`/api/users/${MISSING_ID}/activity.png`, u.token), 404, "not_found");
});

group("pdf", async (t) => {
  const u = await mkUser("pd");
  await mkPost(u, "First post with Latin-1 chars: café, naïve, über");
  await mkPost(u, "Non Latin-1: Привет мир 😀 你好 — must become ? marks");
  await mkPost(u, "A long post. ".repeat(35).trim());
  const r = await get(`/api/me/export.pdf`, u.token);
  t.status("export.pdf → 200", r, 200);
  t.check("Content-Type application/pdf", ctype(r) === "application/pdf", `${r.headers.get("content-type")}`);
  const cd = r.headers.get("content-disposition") ?? "";
  t.check(`Content-Disposition attachment; filename="export-{username}.pdf"`, cd.replace(/;\s*/g, "; ").trim() === `attachment; filename="export-${u.username}.pdf"`, `content-disposition=${cd}`);
  t.check("starts with %PDF-", r.bytes.subarray(0, 5).toString("latin1") === "%PDF-", JSON.stringify(r.bytes.subarray(0, 16).toString("latin1")));
  t.check("ends with %%EOF (last 1 KiB)", r.bytes.subarray(-1024).toString("latin1").includes("%%EOF"), JSON.stringify(r.bytes.subarray(-32).toString("latin1")));
  t.check("size > 1 KiB", r.bytes.length > 1024, `${r.bytes.length} bytes`);
  t.check("uses built-in Helvetica (no embedded font files)", /Helvetica/.test(r.bytes.toString("latin1")) && !/FontFile/.test(r.bytes.toString("latin1")), "no /Helvetica or found /FontFile");
  const s = await get(`/api/me/export.pdf`, tokenFor(SEED_USER));
  t.check("seeded user1 (≥ 100 posts) → 200 valid PDF, larger than a 3-post export", s.status === 200 && s.bytes.subarray(0, 5).toString("latin1") === "%PDF-" && s.bytes.length > r.bytes.length, `${snip(s)} size=${s.bytes.length} vs ${r.bytes.length}`);
  t.err("export.pdf without token → 401", await get(`/api/me/export.pdf`), 401, "unauthorized");
});

// ================================================================================================
// main
// ================================================================================================
console.log(`Contract tests → ${BASE} (run ${RUN})`);
try {
  const h = await fetch(BASE + "/health", { signal: AbortSignal.timeout(5000) });
  if (h.status !== 200) throw new Error(`status ${h.status}`);
} catch (e) {
  console.log(`FAIL preflight :: GET /health — ${(e as Error).message}`);
  console.log(`\nSUMMARY: 0 passed, 1 failed (app not reachable at ${BASE})`);
  process.exit(1);
}
const started = Date.now();
for (const [name, fn] of groups) {
  if (ONLY && !ONLY.test(name)) continue;
  const t = new T(name);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      fn(t),
      new Promise((_, rej) => {
        timer = setTimeout(() => rej(new Error(`group timed out after ${GROUP_TIMEOUT} ms`)), GROUP_TIMEOUT);
      }),
    ]);
  } catch (e) {
    t.check("group finished without error", false, (e as Error).message);
  } finally {
    clearTimeout(timer);
  }
}
const secs = ((Date.now() - started) / 1000).toFixed(1);
console.log(`\n${"=".repeat(80)}`);
if (failures.length) {
  console.log(`FAILURES (${failures.length}):`);
  for (const f of failures) console.log(`  ${f}`);
}
console.log(`SUMMARY: ${passed} passed, ${failed} failed, ${passed + failed} checks in ${secs}s against ${BASE}`);
process.exit(failed === 0 ? 0 : 1);
