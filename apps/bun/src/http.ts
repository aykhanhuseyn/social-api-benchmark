/** HTTP helpers: error type, JSON responses, body reading and input validation. */

export type ErrorCode =
  | "bad_request"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "payload_too_large"
  | "unsupported_media_type"
  | "rate_limited"
  | "internal"
  | "unavailable";

const STATUS: Record<ErrorCode, number> = {
  bad_request: 400,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  payload_too_large: 413,
  unsupported_media_type: 415,
  rate_limited: 429,
  internal: 500,
  unavailable: 503, // admission control (src/limiter.ts): overloaded, retry later
};

/** Thrown by handlers and helpers; mapped to the SPEC §2.1 error body. */
export class HttpError extends Error {
  readonly status: number;
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
    this.status = STATUS[code];
  }
}

export const badRequest = (msg: string): HttpError => new HttpError("bad_request", msg);
export const notFound = (msg: string): HttpError => new HttpError("not_found", msg);
export const forbidden = (msg: string): HttpError => new HttpError("forbidden", msg);

const JSON_TYPE = "application/json;charset=utf-8";
const JSON_HEADERS = { "Content-Type": JSON_TYPE } as const;

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

/** A pre-serialized JSON body (used by the Redis cache path). */
export function rawJson(body: string, xCache: "HIT" | "MISS"): Response {
  return new Response(body, { status: 200, headers: { "Content-Type": JSON_TYPE, "X-Cache": xCache } });
}

export function noContent(): Response {
  return new Response(null, { status: 204 });
}

export function errorResponse(code: ErrorCode, message: string): Response {
  return json({ error: { code, message } }, STATUS[code]);
}

export const NOT_FOUND_ROUTE = (): Response => errorResponse("not_found", "route not found");

// ------------------------------------------------------------------ body

export const MAX_JSON_BODY = 64 * 1024;
const decoder = new TextDecoder("utf-8", { fatal: true });

export type JsonObject = Record<string, unknown>;

/**
 * Reads the whole request body, at most `limit` bytes; returns null when it is larger.
 * With Content-Length the size is checked before reading. Without it (chunked) the body is read as
 * a stream and reading stops at the limit, so no more than `limit` bytes are ever buffered.
 */
export async function readBodyLimited(req: Request, limit: number): Promise<Uint8Array | null> {
  const cl = req.headers.get("content-length");
  if (cl !== null) {
    if (Number(cl) > limit) return null;
    const b = await req.bytes();
    return b.byteLength > limit ? null : b;
  }
  const body = req.body;
  if (body === null) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  if (chunks.length === 1) return chunks[0]!;
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

/** Reads a JSON object body. 413 if > 64 KiB, 400 if not valid JSON or not an object. */
export async function readJson(req: Request): Promise<JsonObject> {
  const buf = await readBodyLimited(req, MAX_JSON_BODY);
  if (buf === null) throw new HttpError("payload_too_large", "body too large");
  let v: unknown;
  try {
    v = JSON.parse(decoder.decode(buf));
  } catch {
    throw badRequest("invalid JSON body");
  }
  if (v === null || typeof v !== "object" || Array.isArray(v)) throw badRequest("JSON body must be an object");
  return v as JsonObject;
}

// ------------------------------------------------------------------ validation

/** Number of Unicode code points. */
export function cpLen(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    // count a surrogate pair once
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) i++;
    }
    n++;
  }
  return n;
}

/** PostgreSQL text cannot hold U+0000: reject it as a validation error instead of a 500. */
export function noNul(v: string, field: string): void {
  if (v.includes("\0")) throw badRequest(`${field} contains a NUL character`);
}

/** Required string field, trimmed, length in code points within [min, max]. */
export function reqText(body: JsonObject, field: string, min: number, max: number): string {
  const v = body[field];
  if (typeof v !== "string") throw badRequest(`${field} is required`);
  noNul(v, field);
  const t = v.trim();
  const n = cpLen(t);
  if (n < min || n > max) throw badRequest(`${field} must be ${min}..${max} characters`);
  return t;
}

/** Optional string field (absent or null = undefined), trimmed, length within [min, max]. */
export function optText(body: JsonObject, field: string, min: number, max: number): string | undefined {
  const v = body[field];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string") throw badRequest(`${field} must be a string`);
  noNul(v, field);
  const t = v.trim();
  const n = cpLen(t);
  if (n < min || n > max) throw badRequest(`${field} must be ${min}..${max} characters`);
  return t;
}

/** Required raw (not trimmed) string, length within [min, max]. Used for passwords. */
export function reqRaw(body: JsonObject, field: string, min: number, max: number): string {
  const v = body[field];
  if (typeof v !== "string") throw badRequest(`${field} is required`);
  noNul(v, field);
  const n = cpLen(v);
  if (n < min || n > max) throw badRequest(`${field} must be ${min}..${max} characters`);
  return v;
}

/** Positive int64. Values above 2^53-1 are kept as bigint so that no precision is lost. */
export type Id = number | bigint;

const INT64_MAX = 9223372036854775807n;
const ID_RE = /^[1-9][0-9]{0,18}$/;

/** Parses a positive int64 from a string, or returns null. */
export function parseIdStr(s: string): Id | null {
  if (!ID_RE.test(s)) return null;
  if (s.length < 16) return Number(s);
  const b = BigInt(s);
  if (b > INT64_MAX) return null;
  return b <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(b) : b;
}

export function pathId(s: string | undefined): Id {
  const id = s === undefined ? null : parseIdStr(s);
  if (id === null) throw badRequest("invalid id");
  return id;
}

/** Optional positive int64 in a JSON body (JSON number). */
export function optBodyId(body: JsonObject, field: string): Id | null {
  const v = body[field];
  if (v === undefined || v === null) return null;
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v <= 0) throw badRequest(`${field} must be a positive integer`);
  return v;
}

export function query(req: Request): URLSearchParams {
  const i = req.url.indexOf("?");
  return new URLSearchParams(i === -1 ? "" : req.url.slice(i + 1));
}

export interface Page {
  limit: number;
  before: Id | null;
}

const LIMIT_RE = /^[0-9]{1,3}$/;

/** SPEC §2.2: limit 1..100 (default 20), before positive int64 (optional). */
export function parsePage(q: URLSearchParams): Page {
  const l = q.get("limit");
  let limit = 20;
  if (l !== null) {
    if (!LIMIT_RE.test(l)) throw badRequest("invalid limit");
    limit = Number(l);
    if (limit < 1 || limit > 100) throw badRequest("invalid limit");
  }
  const b = q.get("before");
  let before: Id | null = null;
  if (b !== null) {
    before = parseIdStr(b);
    if (before === null) throw badRequest("invalid before");
  }
  return { limit, before };
}

/** Builds a paged response. `cursorOf` returns the cursor of an item. */
export function paged<T>(items: T[], limit: number, cursorOf: (item: T) => number): { items: T[]; next_cursor: number | null } {
  const last = items[items.length - 1];
  return { items, next_cursor: items.length === limit && last !== undefined ? cursorOf(last) : null };
}

/** ISO-8601 UTC with milliseconds and Z. */
export function iso(d: Date | string | null): string | null {
  if (d === null) return null;
  return (d instanceof Date ? d : new Date(d)).toISOString();
}

export function isoReq(d: Date | string): string {
  return (d instanceof Date ? d : new Date(d)).toISOString();
}
