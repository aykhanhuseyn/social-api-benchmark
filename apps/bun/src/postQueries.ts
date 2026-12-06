/**
 * Post projection queries (SPEC §8). Each query is a separate static tagged template so that
 * Bun caches one named prepared statement per query.
 */
import { sql } from "./db.ts";
import type { Id } from "./http.ts";
import { post, publicPost, type Post, type PostRow, type PublicPost } from "./models.ts";

export async function getPost(id: Id, me: number): Promise<Post | null> {
  const rows = await sql<PostRow[]>`
    SELECT p.id, p.body, p.created_at, p.updated_at, p.like_count, p.comment_count,
           u.id AS author_id, u.username, u.display_name, u.avatar_key,
           m.id AS media_id, m.width AS media_width, m.height AS media_height,
           EXISTS (SELECT 1 FROM likes l     WHERE l.post_id = p.id AND l.user_id = ${me}) AS liked_by_me,
           EXISTS (SELECT 1 FROM bookmarks b WHERE b.post_id = p.id AND b.user_id = ${me}) AS bookmarked_by_me
    FROM posts p
    JOIN users u ON u.id = p.user_id
    LEFT JOIN media m ON m.id = p.media_id
    WHERE p.id = ${id}`;
  const r = rows[0];
  return r === undefined ? null : post(r);
}

export async function userPosts(uid: Id, me: number, before: Id | null, limit: number): Promise<Post[]> {
  const rows = await sql<PostRow[]>`
    SELECT p.id, p.body, p.created_at, p.updated_at, p.like_count, p.comment_count,
           u.id AS author_id, u.username, u.display_name, u.avatar_key,
           m.id AS media_id, m.width AS media_width, m.height AS media_height,
           EXISTS (SELECT 1 FROM likes l     WHERE l.post_id = p.id AND l.user_id = ${me}) AS liked_by_me,
           EXISTS (SELECT 1 FROM bookmarks b WHERE b.post_id = p.id AND b.user_id = ${me}) AS bookmarked_by_me
    FROM posts p
    JOIN users u ON u.id = p.user_id
    LEFT JOIN media m ON m.id = p.media_id
    WHERE p.user_id = ${uid} AND (${before}::bigint IS NULL OR p.id < ${before})
    ORDER BY p.id DESC LIMIT ${limit}`;
  return rows.map(post);
}

export async function homeFeed(me: number, before: Id | null, limit: number): Promise<Post[]> {
  const rows = await sql<PostRow[]>`
    SELECT p.id, p.body, p.created_at, p.updated_at, p.like_count, p.comment_count,
           u.id AS author_id, u.username, u.display_name, u.avatar_key,
           m.id AS media_id, m.width AS media_width, m.height AS media_height,
           EXISTS (SELECT 1 FROM likes l     WHERE l.post_id = p.id AND l.user_id = ${me}) AS liked_by_me,
           EXISTS (SELECT 1 FROM bookmarks b WHERE b.post_id = p.id AND b.user_id = ${me}) AS bookmarked_by_me
    FROM (
      -- SPEC §8 fan-in: newest N post ids per followed user (and me) via posts_user_id, then merge
      SELECT fp.id FROM (SELECT ${me}::bigint AS uid UNION ALL SELECT followee_id FROM follows WHERE follower_id = ${me}) f
      CROSS JOIN LATERAL (
        SELECT id FROM posts WHERE user_id = f.uid AND (${before}::bigint IS NULL OR id < ${before})
        ORDER BY id DESC LIMIT ${limit}
      ) fp
      ORDER BY fp.id DESC LIMIT ${limit}
    ) ids
    JOIN posts p ON p.id = ids.id
    JOIN users u ON u.id = p.user_id
    LEFT JOIN media m ON m.id = p.media_id
    ORDER BY p.id DESC`;
  return rows.map(post);
}

export async function globalFeed(me: number, before: Id | null, limit: number): Promise<Post[]> {
  const rows = await sql<PostRow[]>`
    SELECT p.id, p.body, p.created_at, p.updated_at, p.like_count, p.comment_count,
           u.id AS author_id, u.username, u.display_name, u.avatar_key,
           m.id AS media_id, m.width AS media_width, m.height AS media_height,
           EXISTS (SELECT 1 FROM likes l     WHERE l.post_id = p.id AND l.user_id = ${me}) AS liked_by_me,
           EXISTS (SELECT 1 FROM bookmarks b WHERE b.post_id = p.id AND b.user_id = ${me}) AS bookmarked_by_me
    FROM posts p
    JOIN users u ON u.id = p.user_id
    LEFT JOIN media m ON m.id = p.media_id
    WHERE (${before}::bigint IS NULL OR p.id < ${before})
    ORDER BY p.id DESC LIMIT ${limit}`;
  return rows.map(post);
}

export async function searchPosts(q: string, me: number, before: Id | null, limit: number): Promise<Post[]> {
  const rows = await sql<PostRow[]>`
    SELECT p.id, p.body, p.created_at, p.updated_at, p.like_count, p.comment_count,
           u.id AS author_id, u.username, u.display_name, u.avatar_key,
           m.id AS media_id, m.width AS media_width, m.height AS media_height,
           EXISTS (SELECT 1 FROM likes l     WHERE l.post_id = p.id AND l.user_id = ${me}) AS liked_by_me,
           EXISTS (SELECT 1 FROM bookmarks b WHERE b.post_id = p.id AND b.user_id = ${me}) AS bookmarked_by_me
    FROM posts p
    JOIN users u ON u.id = p.user_id
    LEFT JOIN media m ON m.id = p.media_id
    WHERE p.search @@ plainto_tsquery('english', ${q}) AND (${before}::bigint IS NULL OR p.id < ${before})
    ORDER BY p.id DESC LIMIT ${limit}`;
  return rows.map(post);
}

export async function hashtagPosts(tag: string, me: number, before: Id | null, limit: number): Promise<Post[]> {
  const rows = await sql<PostRow[]>`
    SELECT p.id, p.body, p.created_at, p.updated_at, p.like_count, p.comment_count,
           u.id AS author_id, u.username, u.display_name, u.avatar_key,
           m.id AS media_id, m.width AS media_width, m.height AS media_height,
           EXISTS (SELECT 1 FROM likes l     WHERE l.post_id = p.id AND l.user_id = ${me}) AS liked_by_me,
           EXISTS (SELECT 1 FROM bookmarks b WHERE b.post_id = p.id AND b.user_id = ${me}) AS bookmarked_by_me
    FROM posts p
    JOIN users u ON u.id = p.user_id
    LEFT JOIN media m ON m.id = p.media_id
    JOIN post_hashtags ph ON ph.post_id = p.id
    JOIN hashtags h ON h.id = ph.hashtag_id
    WHERE h.tag = ${tag} AND (${before}::bigint IS NULL OR p.id < ${before})
    ORDER BY p.id DESC LIMIT ${limit}`;
  return rows.map(post);
}

export async function myLikes(me: number, before: Id | null, limit: number): Promise<Post[]> {
  const rows = await sql<PostRow[]>`
    SELECT p.id, p.body, p.created_at, p.updated_at, p.like_count, p.comment_count,
           u.id AS author_id, u.username, u.display_name, u.avatar_key,
           m.id AS media_id, m.width AS media_width, m.height AS media_height,
           EXISTS (SELECT 1 FROM likes l     WHERE l.post_id = p.id AND l.user_id = ${me}) AS liked_by_me,
           EXISTS (SELECT 1 FROM bookmarks b WHERE b.post_id = p.id AND b.user_id = ${me}) AS bookmarked_by_me
    FROM posts p
    JOIN users u ON u.id = p.user_id
    LEFT JOIN media m ON m.id = p.media_id
    JOIN likes lk ON lk.post_id = p.id
    WHERE lk.user_id = ${me} AND (${before}::bigint IS NULL OR p.id < ${before})
    ORDER BY p.id DESC LIMIT ${limit}`;
  return rows.map(post);
}

export async function myBookmarks(me: number, before: Id | null, limit: number): Promise<Post[]> {
  const rows = await sql<PostRow[]>`
    SELECT p.id, p.body, p.created_at, p.updated_at, p.like_count, p.comment_count,
           u.id AS author_id, u.username, u.display_name, u.avatar_key,
           m.id AS media_id, m.width AS media_width, m.height AS media_height,
           EXISTS (SELECT 1 FROM likes l     WHERE l.post_id = p.id AND l.user_id = ${me}) AS liked_by_me,
           EXISTS (SELECT 1 FROM bookmarks b WHERE b.post_id = p.id AND b.user_id = ${me}) AS bookmarked_by_me
    FROM posts p
    JOIN users u ON u.id = p.user_id
    LEFT JOIN media m ON m.id = p.media_id
    JOIN bookmarks bk ON bk.post_id = p.id
    WHERE bk.user_id = ${me} AND (${before}::bigint IS NULL OR p.id < ${before})
    ORDER BY p.id DESC LIMIT ${limit}`;
  return rows.map(post);
}

export async function trendingPosts(): Promise<PublicPost[]> {
  const rows = await sql<PostRow[]>`
    SELECT p.id, p.body, p.created_at, p.updated_at, p.like_count, p.comment_count,
           u.id AS author_id, u.username, u.display_name, u.avatar_key,
           m.id AS media_id, m.width AS media_width, m.height AS media_height
    FROM posts p
    JOIN users u ON u.id = p.user_id
    LEFT JOIN media m ON m.id = p.media_id
    WHERE p.created_at > now() - interval '7 days'
    ORDER BY p.like_count DESC, p.id DESC LIMIT 20`;
  return rows.map(publicPost);
}
