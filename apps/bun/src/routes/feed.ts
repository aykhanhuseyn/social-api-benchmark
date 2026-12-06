/** Feeds, trending, search, hashtags (#39-45). */
import { cached } from "../cache.ts";
import { num, sql } from "../db.ts";
import type { AuthedHandler } from "../handler.ts";
import { badRequest, cpLen, json, paged, parsePage, query } from "../http.ts";
import { postCursor, userSummary, type UserSummaryRow } from "../models.ts";
import { globalFeed, hashtagPosts, homeFeed, searchPosts, trendingPosts } from "../postQueries.ts";

export const feed: AuthedHandler = async (req, me) => {
  const { limit, before } = parsePage(query(req));
  return json(paged(await homeFeed(me, before, limit), limit, postCursor));
};

export const feedGlobal: AuthedHandler = async (req, me) => {
  const { limit, before } = parsePage(query(req));
  return json(paged(await globalFeed(me, before, limit), limit, postCursor));
};

export const trendingPostsH: AuthedHandler = () =>
  cached("cache:trending:posts", 30, async () => ({ items: await trendingPosts() }));

export const searchPostsH: AuthedHandler = async (req, me) => {
  const q = query(req);
  const text = q.get("q");
  if (text === null || text.includes("\0")) throw badRequest("q is required");
  const n = cpLen(text);
  if (n < 1 || n > 100) throw badRequest("q must be 1..100 characters");
  const { limit, before } = parsePage(q);
  return json(paged(await searchPosts(text, me, before, limit), limit, postCursor));
};

const USER_Q_RE = /^[A-Za-z0-9_]{1,30}$/;

export const searchUsers: AuthedHandler = async (req) => {
  const q = query(req).get("q");
  if (q === null || !USER_Q_RE.test(q)) throw badRequest("invalid q");
  const escaped = q.replace(/[\\_%]/g, "\\$&");
  const rows = await sql<UserSummaryRow[]>`
    SELECT id, username, display_name, avatar_key FROM users
    WHERE lower(username) LIKE lower(${escaped}) || '%' ORDER BY lower(username) LIMIT 20`;
  return json({ items: rows.map(userSummary) });
};

const TAG_RE = /^[A-Za-z0-9_]{1,50}$/;

export const hashtagPostsH: AuthedHandler = async (req, me) => {
  const tag = req.params.tag ?? "";
  if (!TAG_RE.test(tag)) throw badRequest("invalid tag");
  const { limit, before } = parsePage(query(req));
  return json(paged(await hashtagPosts(tag.toLowerCase(), me, before, limit), limit, postCursor));
};

export const trendingHashtags: AuthedHandler = () =>
  cached("cache:trending:hashtags", 60, async () => {
    const rows = await sql<{ tag: string; post_count: string | number }[]>`
      SELECT h.tag, count(*) AS post_count
      FROM post_hashtags ph JOIN posts p ON p.id = ph.post_id JOIN hashtags h ON h.id = ph.hashtag_id
      WHERE p.created_at > now() - interval '7 days'
      GROUP BY h.tag ORDER BY post_count DESC, h.tag ASC LIMIT 10`;
    return { items: rows.map((r) => ({ tag: r.tag, post_count: num(r.post_count) })) };
  });
