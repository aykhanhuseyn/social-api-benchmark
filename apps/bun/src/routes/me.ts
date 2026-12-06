/** Me endpoints (#6-12). */
import { hashPassword, verifyPassword } from "../auth.ts";
import { cacheDel } from "../cache.ts";
import { num, sql } from "../db.ts";
import type { AuthedHandler } from "../handler.ts";
import { badRequest, forbidden, json, noContent, notFound, optText, paged, parsePage, query, readJson, reqRaw } from "../http.ts";
import { avatar, readUpload } from "../imaging.ts";
import { pdfLimiter, uploadLimiter } from "../limiter.ts";
import { me as meJson, postCursor, type MeRow } from "../models.ts";
import { renderExportPdf, type ExportPost } from "../pdf.ts";
import { myBookmarks, myLikes } from "../postQueries.ts";
import { putObject } from "../storage.ts";

export async function loadMe(id: number): Promise<MeRow> {
  const rows = await sql<MeRow[]>`
    SELECT id, username, email, display_name, bio, avatar_key, follower_count, following_count, post_count, created_at
    FROM users WHERE id = ${id}`;
  const row = rows[0];
  if (row === undefined) throw notFound("user not found");
  return row;
}

export const getMe: AuthedHandler = async (_req, me) => json(meJson(await loadMe(me)));

export const patchMe: AuthedHandler = async (req, me) => {
  const body = await readJson(req);
  const displayName = optText(body, "display_name", 1, 50) ?? null;
  const bio = optText(body, "bio", 0, 280) ?? null;
  const rows = await sql<MeRow[]>`
    UPDATE users SET display_name = COALESCE(${displayName}::text, display_name), bio = COALESCE(${bio}::text, bio)
    WHERE id = ${me}
    RETURNING id, username, email, display_name, bio, avatar_key, follower_count, following_count, post_count, created_at`;
  const row = rows[0];
  if (row === undefined) throw notFound("user not found");
  await cacheDel(`cache:user:${me}`);
  return json(meJson(row));
};

export const changePassword: AuthedHandler = async (req, me) => {
  const body = await readJson(req);
  const current = body.current_password;
  if (typeof current !== "string" || current.length === 0) throw badRequest("current_password is required");
  const next = reqRaw(body, "new_password", 8, 72);
  const rows = await sql<{ password_hash: string }[]>`SELECT password_hash FROM users WHERE id = ${me}`;
  const row = rows[0];
  if (row === undefined) throw notFound("user not found");
  if (!(await verifyPassword(current, row.password_hash))) throw forbidden("current password is wrong");
  const hash = await hashPassword(next);
  await sql`UPDATE users SET password_hash = ${hash} WHERE id = ${me}`;
  return noContent();
};

export const uploadAvatar: AuthedHandler = (req, me) => uploadLimiter.run(req.signal, () => saveAvatar(req, me));

async function saveAvatar(req: Request, me: number): Promise<Response> {
  const upload = await readUpload(req);
  const jpeg = await avatar(upload);
  const key = `avatars/${me}.jpg`;
  await putObject(key, jpeg, "image/jpeg");
  const rows = await sql<MeRow[]>`
    UPDATE users SET avatar_key = ${key} WHERE id = ${me}
    RETURNING id, username, email, display_name, bio, avatar_key, follower_count, following_count, post_count, created_at`;
  const row = rows[0];
  if (row === undefined) throw notFound("user not found");
  await cacheDel(`cache:user:${me}`);
  return json(meJson(row));
}

export const bookmarks: AuthedHandler = async (req, me) => {
  const { limit, before } = parsePage(query(req));
  return json(paged(await myBookmarks(me, before, limit), limit, postCursor));
};

export const likes: AuthedHandler = async (req, me) => {
  const { limit, before } = parsePage(query(req));
  return json(paged(await myLikes(me, before, limit), limit, postCursor));
};

interface ExportPostRow {
  body: string;
  created_at: Date;
  like_count: number;
  comment_count: number;
}

export const exportPdf: AuthedHandler = (req, me) => pdfLimiter.run(req.signal, () => buildExport(me));

async function buildExport(me: number): Promise<Response> {
  const [user, posts] = await Promise.all([
    loadMe(me),
    sql<ExportPostRow[]>`
      SELECT body, created_at, like_count, comment_count FROM posts
      WHERE user_id = ${me} ORDER BY id DESC LIMIT 100`,
  ]);
  const list: ExportPost[] = posts.map((p) => ({
    body: p.body,
    created_at: p.created_at,
    like_count: num(p.like_count),
    comment_count: num(p.comment_count),
  }));
  const pdf = await renderExportPdf(
    {
      username: user.username,
      display_name: user.display_name,
      bio: user.bio,
      follower_count: num(user.follower_count),
      following_count: num(user.following_count),
      post_count: num(user.post_count),
    },
    list,
    new Date().toISOString(),
  );
  return new Response(pdf, {
    headers: {
      "Content-Type": "application/pdf",
      // Usernames are [A-Za-z0-9_] by validation; the filter is defense in depth for the quoted header value.
      "Content-Disposition": `attachment; filename="export-${user.username.replace(/[^A-Za-z0-9_.-]/g, "_")}.pdf"`,
    },
  });
}
