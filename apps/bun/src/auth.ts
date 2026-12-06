/** JWT HS256 (SPEC §2.3) and bcrypt password helpers. Stateless: no DB lookup per request. */
import { createHmac, timingSafeEqual } from "node:crypto";
import { config } from "./config.ts";
import { HttpError } from "./http.ts";

const TOKEN_TTL_S = 86_400;
const LEEWAY_S = 30;
const SUB_RE = /^[1-9][0-9]{0,15}$/;

function b64url(s: string): string {
  return Buffer.from(s, "utf8").toString("base64url");
}

const HEADER_B64 = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));

/** HS256 signature of `data`, base64url without padding (43 chars). */
function sign(data: string): string {
  return createHmac("sha256", config.jwtSecret).update(data).digest("base64url");
}

export function issueToken(userId: number): string {
  const iat = Math.floor(Date.now() / 1000);
  const payload = b64url(JSON.stringify({ sub: String(userId), iat, exp: iat + TOKEN_TTL_S }));
  const data = `${HEADER_B64}.${payload}`;
  return `${data}.${sign(data)}`;
}

function decodeSegment(seg: string): unknown {
  try {
    return JSON.parse(Buffer.from(seg, "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

const unauthorized = (msg: string): HttpError => new HttpError("unauthorized", msg);

/** Verifies a JWT and returns the user id (sub). Throws 401 on any problem. */
export function verifyToken(token: string): number {
  const d1 = token.indexOf(".");
  const d2 = token.indexOf(".", d1 + 1);
  if (d1 <= 0 || d2 <= d1 + 1 || d2 === token.length - 1 || token.indexOf(".", d2 + 1) !== -1) {
    throw unauthorized("malformed token");
  }
  const headerSeg = token.slice(0, d1);
  if (headerSeg !== HEADER_B64) {
    // Same meaning, other encoding (key order, spaces): decode and check alg strictly.
    const h = decodeSegment(headerSeg) as { alg?: unknown } | null;
    if (h === null || typeof h !== "object" || h.alg !== "HS256") throw unauthorized("unsupported token algorithm");
  }
  // Compare the encoded signature text, not decoded bytes: Buffer's base64url decoder is lenient
  // (skips bad characters, ignores the unused low bits of the last character), which would accept
  // several different strings as the same signature.
  const sig = Buffer.from(token.slice(d2 + 1), "utf8");
  const expected = Buffer.from(sign(token.slice(0, d2)), "latin1");
  if (sig.length !== expected.length || !timingSafeEqual(sig, expected)) throw unauthorized("bad token signature");
  const p = decodeSegment(token.slice(d1 + 1, d2)) as { sub?: unknown; exp?: unknown } | null;
  if (p === null || typeof p !== "object") throw unauthorized("bad token payload");
  if (typeof p.exp !== "number" || !(p.exp + LEEWAY_S > Date.now() / 1000)) throw unauthorized("token expired");
  // sub must be a positive int64; ids above 2^53 cannot be issued by this service, so they are rejected.
  if (typeof p.sub !== "string" || !SUB_RE.test(p.sub)) throw unauthorized("bad token subject");
  const id = Number(p.sub);
  if (!Number.isSafeInteger(id)) throw unauthorized("bad token subject");
  return id;
}

/** Returns the authenticated user id or throws 401. */
export function requireAuth(req: Request): number {
  const h = req.headers.get("authorization");
  if (h === null || h.length < 8 || h.slice(0, 7).toLowerCase() !== "bearer ") throw unauthorized("missing bearer token");
  return verifyToken(h.slice(7).trim());
}

// ------------------------------------------------------------------ passwords

export function hashPassword(pw: string): Promise<string> {
  return Bun.password.hash(pw, { algorithm: "bcrypt", cost: 10 });
}

export function verifyPassword(pw: string, hash: string): Promise<boolean> {
  return Bun.password.verify(pw, hash, "bcrypt").catch(() => false);
}

/** Fixed bcrypt (cost 10) hash used for unknown users, so timing does not leak existence. */
export const DUMMY_HASH = "$2a$10$xIxD3YB8JV3fkp9RFpNGVu0KaPXiN3mAd6hGFEKTVYsifVUoJI01y";
