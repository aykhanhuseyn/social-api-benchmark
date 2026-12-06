/** Global stats and leaderboard (#57-58). */
import { cached } from "../cache.ts";
import { num, sql } from "../db.ts";
import type { AuthedHandler } from "../handler.ts";
import { userPublic, type UserPublicRow } from "../models.ts";

interface CountsRow {
  users: string;
  posts: string;
  comments: string;
  likes: string;
  follows: string;
}

export const stats: AuthedHandler = () =>
  cached("cache:stats", 30, async () => {
    const rows = await sql<CountsRow[]>`
      SELECT (SELECT count(*) FROM users) AS users, (SELECT count(*) FROM posts) AS posts,
             (SELECT count(*) FROM comments) AS comments, (SELECT count(*) FROM likes) AS likes,
             (SELECT count(*) FROM follows) AS follows`;
    const r = rows[0]!;
    return {
      users: num(r.users),
      posts: num(r.posts),
      comments: num(r.comments),
      likes: num(r.likes),
      follows: num(r.follows),
      generated_at: new Date().toISOString(),
    };
  });

export const leaderboard: AuthedHandler = () =>
  cached("cache:leaderboard", 60, async () => {
    const rows = await sql<UserPublicRow[]>`
      SELECT id, username, display_name, bio, avatar_key, follower_count, following_count, post_count, created_at
      FROM users ORDER BY follower_count DESC, id ASC LIMIT 20`;
    return { items: rows.map(userPublic) };
  });
