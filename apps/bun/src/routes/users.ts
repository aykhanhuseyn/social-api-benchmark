/** Users endpoints (#13-26). */
import { cached } from "../cache.ts";
import { FK_VIOLATION, num, pgCode, sql } from "../db.ts";
import type { AuthedHandler, PublicHandler } from "../handler.ts";
import { badRequest, json, noContent, notFound, paged, parsePage, pathId, query, type Id } from "../http.ts";
import { activityChart, identicon } from "../imaging.ts";
import { renderLimiter } from "../limiter.ts";
import { postCursor, userCursor, userPublic, userSummary, type UserPublic, type UserPublicRow, type UserSummaryRow } from "../models.ts";
import { userPosts } from "../postQueries.ts";
import { getObject } from "../storage.ts";

async function loadUserPublic(id: Id): Promise<UserPublic> {
  const rows = await sql<UserPublicRow[]>`
    SELECT id, username, display_name, bio, avatar_key, follower_count, following_count, post_count, created_at
    FROM users WHERE id = ${id}`;
  const row = rows[0];
  if (row === undefined) throw notFound("user not found");
  return userPublic(row);
}

export const getUser: AuthedHandler = (req) => {
  const id = pathId(req.params.id);
  return cached(`cache:user:${id}`, 60, () => loadUserPublic(id));
};

export const getUserByUsername: AuthedHandler = async (req) => {
  const username = req.params.username ?? "";
  if (username.length === 0 || username.length > 30 || username.includes("\0")) throw notFound("user not found");
  const rows = await sql<UserPublicRow[]>`
    SELECT id, username, display_name, bio, avatar_key, follower_count, following_count, post_count, created_at
    FROM users WHERE lower(username) = lower(${username})`;
  const row = rows[0];
  if (row === undefined) throw notFound("user not found");
  return json(userPublic(row));
};

export const getUserPosts: AuthedHandler = async (req, me) => {
  const uid = pathId(req.params.id);
  const { limit, before } = parsePage(query(req));
  return json(paged(await userPosts(uid, me, before, limit), limit, postCursor));
};

export const getFollowers: AuthedHandler = async (req) => {
  const uid = pathId(req.params.id);
  const { limit, before } = parsePage(query(req));
  const rows = await sql<UserSummaryRow[]>`
    SELECT u.id, u.username, u.display_name, u.avatar_key
    FROM follows f JOIN users u ON u.id = f.follower_id
    WHERE f.followee_id = ${uid} AND (${before}::bigint IS NULL OR f.follower_id < ${before})
    ORDER BY f.follower_id DESC LIMIT ${limit}`;
  return json(paged(rows.map(userSummary), limit, userCursor));
};

export const getFollowing: AuthedHandler = async (req) => {
  const uid = pathId(req.params.id);
  const { limit, before } = parsePage(query(req));
  const rows = await sql<UserSummaryRow[]>`
    SELECT u.id, u.username, u.display_name, u.avatar_key
    FROM follows f JOIN users u ON u.id = f.followee_id
    WHERE f.follower_id = ${uid} AND (${before}::bigint IS NULL OR f.followee_id < ${before})
    ORDER BY f.followee_id DESC LIMIT ${limit}`;
  return json(paged(rows.map(userSummary), limit, userCursor));
};

export const follow: AuthedHandler = async (req, me) => {
  const id = pathId(req.params.id);
  if (id === me) throw badRequest("cannot follow yourself");
  try {
    await sql.begin(async (tx) => {
      const ins = await tx`
        INSERT INTO follows (follower_id, followee_id) VALUES (${me}, ${id})
        ON CONFLICT DO NOTHING RETURNING followee_id`;
      if (ins.length > 0) {
        await tx`INSERT INTO notifications (user_id, actor_id, type) VALUES (${id}, ${me}, 'follow')`;
      }
    });
  } catch (err) {
    if (pgCode(err) === FK_VIOLATION) throw notFound("user not found");
    throw err;
  }
  return noContent();
};

export const unfollow: AuthedHandler = async (req, me) => {
  const id = pathId(req.params.id);
  await sql`DELETE FROM follows WHERE follower_id = ${me} AND followee_id = ${id}`;
  return noContent();
};

export const relationship: AuthedHandler = async (req, me) => {
  const id = pathId(req.params.id);
  const rows = await sql<{ following: boolean; followed_by: boolean }[]>`
    SELECT EXISTS(SELECT 1 FROM follows WHERE follower_id = ${me} AND followee_id = ${id}) AS following,
           EXISTS(SELECT 1 FROM follows WHERE follower_id = ${id} AND followee_id = ${me}) AS followed_by`;
  const r = rows[0]!;
  return json({ following: r.following === true, followed_by: r.followed_by === true });
};

export const mutuals: AuthedHandler = async (req, me) => {
  const id = pathId(req.params.id);
  const rows = await sql<UserSummaryRow[]>`
    SELECT u.id, u.username, u.display_name, u.avatar_key
    FROM follows a
    JOIN follows b ON b.follower_id = a.followee_id AND b.followee_id = ${id}
    JOIN users u ON u.id = a.followee_id
    WHERE a.follower_id = ${me} ORDER BY u.id LIMIT 20`;
  return json({ items: rows.map(userSummary) });
};

export const suggestions: AuthedHandler = async (_req, me) => {
  const rows = await sql<(UserSummaryRow & { mutual_count: string | number })[]>`
    SELECT u.id, u.username, u.display_name, u.avatar_key, count(*) AS mutual_count
    FROM follows f1
    JOIN follows f2 ON f2.follower_id = f1.followee_id
    JOIN users u ON u.id = f2.followee_id
    WHERE f1.follower_id = ${me} AND f2.followee_id <> ${me}
      AND NOT EXISTS (SELECT 1 FROM follows f3 WHERE f3.follower_id = ${me} AND f3.followee_id = f2.followee_id)
    GROUP BY u.id ORDER BY mutual_count DESC, u.id ASC LIMIT 10`;
  return json({ items: rows.map((r) => ({ user: userSummary(r), mutual_count: num(r.mutual_count) })) });
};

interface StatsRow {
  post_count: number;
  follower_count: number;
  following_count: number;
  likes_received: string | number;
  comments_received: string | number;
}

export const userStats: AuthedHandler = (req) => {
  const id = pathId(req.params.id);
  return cached(`cache:user_stats:${id}`, 60, async () => {
    const rows = await sql<StatsRow[]>`
      SELECT u.post_count, u.follower_count, u.following_count,
             COALESCE((SELECT sum(like_count)    FROM posts WHERE user_id = u.id), 0) AS likes_received,
             COALESCE((SELECT sum(comment_count) FROM posts WHERE user_id = u.id), 0) AS comments_received
      FROM users u WHERE u.id = ${id}`;
    const s = rows[0];
    if (s === undefined) throw notFound("user not found");
    const tags = await sql<{ tag: string; c: string | number }[]>`
      SELECT h.tag, count(*) AS c FROM post_hashtags ph
      JOIN posts p ON p.id = ph.post_id JOIN hashtags h ON h.id = ph.hashtag_id
      WHERE p.user_id = ${id} GROUP BY h.tag ORDER BY c DESC, h.tag ASC LIMIT 5`;
    return {
      user_id: num(id),
      posts: num(s.post_count),
      followers: num(s.follower_count),
      following: num(s.following_count),
      likes_received: num(s.likes_received),
      comments_received: num(s.comments_received),
      top_hashtags: tags.map((t) => ({ tag: t.tag, count: num(t.c) })),
    };
  });
};

export const getAvatar: PublicHandler = async (req) => {
  const id = pathId(req.params.id);
  const rows = await sql<{ avatar_key: string | null }[]>`SELECT avatar_key FROM users WHERE id = ${id}`;
  const key = rows[0]?.avatar_key;
  if (key === undefined || key === null) throw notFound("avatar not found");
  const bytes = await getObject(key);
  if (bytes === null) throw notFound("avatar not found");
  return new Response(bytes, { headers: { "Content-Type": "image/jpeg" } });
};

export const getIdenticon: PublicHandler = (req) => {
  const id = pathId(req.params.id);
  return renderLimiter.run(req.signal, async () => {
    const rows = await sql<{ username: string }[]>`SELECT username FROM users WHERE id = ${id}`;
    const row = rows[0];
    if (row === undefined) throw notFound("user not found");
    const png = await identicon(row.username);
    return new Response(png, { headers: { "Content-Type": "image/png", "Cache-Control": "public, max-age=86400" } });
  });
};

export const getActivity: AuthedHandler = (req) => {
  const id = pathId(req.params.id);
  return renderLimiter.run(req.signal, () => activity(id));
};

async function activity(id: Id): Promise<Response> {
  const [user, days] = await Promise.all([
    sql<{ id: string }[]>`SELECT id FROM users WHERE id = ${id}`,
    sql<{ days_ago: number; n: string | number }[]>`
      SELECT ((now() AT TIME ZONE 'UTC')::date - (created_at AT TIME ZONE 'UTC')::date) AS days_ago, count(*) AS n
      FROM posts
      WHERE user_id = ${id} AND created_at >= (((now() AT TIME ZONE 'UTC')::date - 29)::timestamp AT TIME ZONE 'UTC')
      GROUP BY 1`,
  ]);
  if (user.length === 0) throw notFound("user not found");
  const counts = new Array<number>(30).fill(0);
  for (const d of days) {
    const ago = num(d.days_ago);
    if (ago >= 0 && ago <= 29) counts[29 - ago] = num(d.n);
  }
  const png = await activityChart(counts);
  return new Response(png, { headers: { "Content-Type": "image/png", "Cache-Control": "private, max-age=60" } });
}
