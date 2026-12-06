/** Posts, likes, comments, bookmarks (#27-38). */
import type { TransactionSQL } from "bun";
import { FK_VIOLATION, num, pgCode, sql } from "../db.ts";
import type { AuthedHandler } from "../handler.ts";
import {
  badRequest,
  forbidden,
  HttpError,
  isoReq,
  json,
  noContent,
  notFound,
  optBodyId,
  paged,
  parsePage,
  pathId,
  query,
  readJson,
  reqText,
  type Id,
} from "../http.ts";
import { userCursor, userSummary, type UserSummaryRow } from "../models.ts";
import { getPost } from "../postQueries.ts";

const HASHTAG_RE = /#([A-Za-z0-9_]{1,50})/g;

/** SPEC §5: lower-case, unique, sorted ascending, first 10. */
export function parseHashtags(body: string): string[] {
  const set = new Set<string>();
  for (const m of body.matchAll(HASHTAG_RE)) set.add(m[1]!.toLowerCase());
  if (set.size === 0) return [];
  return [...set].sort().slice(0, 10);
}

async function insertHashtags(tx: TransactionSQL, postId: number, tags: string[]): Promise<void> {
  if (tags.length === 0) return;
  await tx`
    WITH t AS (
      INSERT INTO hashtags (tag) SELECT unnest(${sql.array(tags, "TEXT")}::text[])
      ON CONFLICT (tag) DO UPDATE SET tag = EXCLUDED.tag RETURNING id
    ) INSERT INTO post_hashtags (post_id, hashtag_id) SELECT ${postId}, id FROM t`;
}

async function returnPost(id: Id, me: number, status: number): Promise<Response> {
  const p = await getPost(id, me);
  if (p === null) throw notFound("post not found"); // deleted concurrently
  return json(p, status);
}

export const createPost: AuthedHandler = async (req, me) => {
  const body = await readJson(req);
  const text = reqText(body, "body", 1, 500);
  const mediaId = optBodyId(body, "media_id");
  const tags = parseHashtags(text);
  const postId = await sql.begin(async (tx) => {
    if (mediaId !== null) {
      const owned = await tx`SELECT 1 FROM media WHERE id = ${mediaId} AND user_id = ${me}`;
      if (owned.length === 0) throw badRequest("media_id not found");
    }
    const rows = await tx<{ id: string }[]>`
      INSERT INTO posts (user_id, body, media_id) VALUES (${me}, ${text}, ${mediaId}) RETURNING id, created_at`;
    const id = num(rows[0]!.id);
    await insertHashtags(tx, id, tags);
    return id;
  });
  return returnPost(postId, me, 201);
};

export const getPostH: AuthedHandler = async (req, me) => {
  const id = pathId(req.params.id);
  const p = await getPost(id, me);
  if (p === null) throw notFound("post not found");
  return json(p);
};

/** After a 0-row owner-scoped write: 404 if the row does not exist, else 403. */
async function missingOrForbidden(postId: Id, what: string): Promise<never> {
  const rows = await sql`SELECT user_id FROM posts WHERE id = ${postId}`;
  if (rows.length === 0) throw notFound(`${what} not found`);
  throw forbidden(`not the owner of this ${what}`);
}

export const patchPost: AuthedHandler = async (req, me) => {
  const id = pathId(req.params.id);
  const body = await readJson(req);
  const text = reqText(body, "body", 1, 500);
  const tags = parseHashtags(text);
  const updated = await sql.begin(async (tx) => {
    const rows = await tx`UPDATE posts SET body = ${text}, updated_at = now() WHERE id = ${id} AND user_id = ${me} RETURNING id`;
    if (rows.length === 0) return false;
    await tx`DELETE FROM post_hashtags WHERE post_id = ${id}`;
    await insertHashtags(tx, num(id), tags);
    return true;
  });
  if (!updated) await missingOrForbidden(id, "post");
  return returnPost(id, me, 200);
};

export const deletePost: AuthedHandler = async (req, me) => {
  const id = pathId(req.params.id);
  const res = await sql`DELETE FROM posts WHERE id = ${id} AND user_id = ${me}`;
  if (res.count === 0) await missingOrForbidden(id, "post");
  return noContent();
};

export const likePost: AuthedHandler = async (req, me) => {
  const id = pathId(req.params.id);
  try {
    await sql.begin(async (tx) => {
      const ins = await tx`INSERT INTO likes (user_id, post_id) VALUES (${me}, ${id}) ON CONFLICT DO NOTHING RETURNING post_id`;
      if (ins.length > 0) {
        await tx`
          INSERT INTO notifications (user_id, actor_id, type, post_id)
          SELECT p.user_id, ${me}, 'like', p.id FROM posts p WHERE p.id = ${id} AND p.user_id <> ${me}`;
      }
    });
  } catch (err) {
    if (pgCode(err) === FK_VIOLATION) throw notFound("post not found");
    throw err;
  }
  return noContent();
};

export const unlikePost: AuthedHandler = async (req, me) => {
  const id = pathId(req.params.id);
  await sql`DELETE FROM likes WHERE user_id = ${me} AND post_id = ${id}`;
  return noContent();
};

export const postLikers: AuthedHandler = async (req) => {
  const id = pathId(req.params.id);
  const { limit, before } = parsePage(query(req));
  const rows = await sql<UserSummaryRow[]>`
    SELECT u.id, u.username, u.display_name, u.avatar_key
    FROM likes l JOIN users u ON u.id = l.user_id
    WHERE l.post_id = ${id} AND (${before}::bigint IS NULL OR l.user_id < ${before})
    ORDER BY l.user_id DESC LIMIT ${limit}`;
  return json(paged(rows.map(userSummary), limit, userCursor));
};

interface CommentRow extends UserSummaryRow {
  comment_id: string;
  post_id: string;
  body: string;
  created_at: Date;
}

function comment(r: CommentRow) {
  return {
    id: num(r.comment_id),
    post_id: num(r.post_id),
    author: userSummary(r),
    body: r.body,
    created_at: isoReq(r.created_at),
  };
}

export const listComments: AuthedHandler = async (req) => {
  const id = pathId(req.params.id);
  const { limit, before } = parsePage(query(req));
  const rows = await sql<CommentRow[]>`
    SELECT c.id AS comment_id, c.post_id, c.body, c.created_at, u.id, u.username, u.display_name, u.avatar_key
    FROM comments c JOIN users u ON u.id = c.user_id
    WHERE c.post_id = ${id} AND (${before}::bigint IS NULL OR c.id < ${before})
    ORDER BY c.id DESC LIMIT ${limit}`;
  return json(paged(rows.map(comment), limit, (c) => c.id));
};

export const createComment: AuthedHandler = async (req, me) => {
  const id = pathId(req.params.id);
  const body = await readJson(req);
  const text = reqText(body, "body", 1, 300);
  let row: CommentRow;
  try {
    row = await sql.begin(async (tx) => {
      const rows = await tx<CommentRow[]>`
        WITH c AS (
          INSERT INTO comments (post_id, user_id, body) VALUES (${id}, ${me}, ${text}) RETURNING id, post_id, body, created_at
        )
        SELECT c.id AS comment_id, c.post_id, c.body, c.created_at, u.id, u.username, u.display_name, u.avatar_key
        FROM c JOIN users u ON u.id = ${me}`;
      await tx`
        INSERT INTO notifications (user_id, actor_id, type, post_id)
        SELECT p.user_id, ${me}, 'comment', p.id FROM posts p WHERE p.id = ${id} AND p.user_id <> ${me}`;
      const r = rows[0];
      if (r === undefined) throw new HttpError("unauthorized", "user no longer exists");
      return r;
    });
  } catch (err) {
    if (pgCode(err) === FK_VIOLATION) throw notFound("post not found");
    throw err;
  }
  return json(comment(row), 201);
};

export const deleteComment: AuthedHandler = async (req, me) => {
  const id = pathId(req.params.id);
  const res = await sql`
    DELETE FROM comments c USING posts p
    WHERE c.id = ${id} AND p.id = c.post_id AND (c.user_id = ${me} OR p.user_id = ${me})`;
  if (res.count === 0) {
    const rows = await sql`SELECT 1 FROM comments WHERE id = ${id}`;
    if (rows.length === 0) throw notFound("comment not found");
    throw forbidden("not allowed to delete this comment");
  }
  return noContent();
};

export const bookmarkPost: AuthedHandler = async (req, me) => {
  const id = pathId(req.params.id);
  try {
    await sql`INSERT INTO bookmarks (user_id, post_id) VALUES (${me}, ${id}) ON CONFLICT DO NOTHING`;
  } catch (err) {
    if (pgCode(err) === FK_VIOLATION) throw notFound("post not found");
    throw err;
  }
  return noContent();
};

export const unbookmarkPost: AuthedHandler = async (req, me) => {
  const id = pathId(req.params.id);
  await sql`DELETE FROM bookmarks WHERE user_id = ${me} AND post_id = ${id}`;
  return noContent();
};
