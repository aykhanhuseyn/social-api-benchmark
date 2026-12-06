/** Auth endpoints (#3-5). */
import { DUMMY_HASH, hashPassword, issueToken, verifyPassword } from "../auth.ts";
import { loginRateLimited } from "../cache.ts";
import { sql, UNIQUE_VIOLATION, pgCode } from "../db.ts";
import type { AuthedHandler, PublicHandler } from "../handler.ts";
import { badRequest, cpLen, HttpError, json, optText, readJson, reqRaw } from "../http.ts";
import { me as meJson, type MeRow } from "../models.ts";

const USERNAME_RE = /^[A-Za-z0-9_]{3,30}$/;
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

interface LoginRow extends MeRow {
  password_hash: string;
}

export const register: PublicHandler = async (req) => {
  const body = await readJson(req);
  const username = body.username;
  if (typeof username !== "string" || !USERNAME_RE.test(username)) throw badRequest("invalid username");
  const email = body.email;
  if (typeof email !== "string" || cpLen(email) > 254 || !EMAIL_RE.test(email) || email.includes("\0")) {
    throw badRequest("invalid email");
  }
  const password = reqRaw(body, "password", 8, 72);
  const displayName = optText(body, "display_name", 1, 50) ?? username;
  const hash = await hashPassword(password);
  let rows: MeRow[];
  try {
    rows = await sql<MeRow[]>`
      INSERT INTO users (username, email, password_hash, display_name)
      VALUES (${username}, ${email.toLowerCase()}, ${hash}, ${displayName})
      RETURNING id, username, email, display_name, bio, avatar_key, follower_count, following_count, post_count, created_at`;
  } catch (err) {
    if (pgCode(err) === UNIQUE_VIOLATION) throw new HttpError("conflict", "username or email already taken");
    throw err;
  }
  const row = rows[0]!;
  const user = meJson(row);
  return json({ token: issueToken(user.id), user }, 201);
};

export const login: PublicHandler = async (req) => {
  const body = await readJson(req);
  const username = body.username;
  const password = body.password;
  // SPEC §4: a username that cannot exist or a bad password shape → 401 at once, with no Redis or DB
  // call (keeps rate-limit keys small and bounded).
  if (typeof username !== "string" || !USERNAME_RE.test(username) || typeof password !== "string") {
    throw new HttpError("unauthorized", "invalid username or password");
  }
  const pwLen = cpLen(password);
  if (pwLen < 1 || pwLen > 72) throw new HttpError("unauthorized", "invalid username or password");
  if (await loginRateLimited(username.toLowerCase())) throw new HttpError("rate_limited", "too many login attempts");
  const rows = await sql<LoginRow[]>`
    SELECT id, username, email, password_hash, display_name, bio, avatar_key, follower_count, following_count, post_count, created_at
    FROM users WHERE lower(username) = lower(${username})`;
  const row = rows[0];
  if (row === undefined) {
    await verifyPassword(password, DUMMY_HASH);
    throw new HttpError("unauthorized", "invalid username or password");
  }
  if (!(await verifyPassword(password, row.password_hash))) throw new HttpError("unauthorized", "invalid username or password");
  const user = meJson(row);
  return json({ token: issueToken(user.id), user });
};

export const refresh: AuthedHandler = (_req, me) => json({ token: issueToken(me) });
