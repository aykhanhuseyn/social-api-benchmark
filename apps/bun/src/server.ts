/** Worker process: one Bun.serve with reusePort. Started by src/index.ts (or directly for dev). */
import { redis, waitForRedis } from "./cache.ts";
import { config } from "./config.ts";
import { sql, waitForDb } from "./db.ts";
import { authed, pub, toErrorResponse } from "./handler.ts";
import { NOT_FOUND_ROUTE } from "./http.ts";
import { ensureBucket } from "./storage.ts";
import * as auth from "./routes/auth.ts";
import * as feed from "./routes/feed.ts";
import * as me from "./routes/me.ts";
import * as media from "./routes/media.ts";
import * as msg from "./routes/messages.ts";
import * as notif from "./routes/notifications.ts";
import * as posts from "./routes/posts.ts";
import * as stats from "./routes/stats.ts";
import { health, ready } from "./routes/system.ts";
import * as users from "./routes/users.ts";

const workerId = process.env.WORKER_ID ?? "0";

process.on("unhandledRejection", (err) => console.error(`[worker ${workerId}] unhandled rejection:`, err));
process.on("uncaughtException", (err) => {
  // State is unknown after an uncaught exception: exit, and the primary stops the container.
  console.error(`[worker ${workerId}] uncaught exception:`, err);
  process.exit(1);
});

const deadline = Date.now() + 60_000;
try {
  await Promise.all([waitForDb(deadline), waitForRedis(deadline), ensureBucket(deadline)]);
} catch (err) {
  console.error(`[worker ${workerId}] startup failed:`, err instanceof Error ? err.message : err);
  process.exit(1);
}

const server = Bun.serve({
  hostname: "0.0.0.0",
  port: config.port,
  reusePort: true,
  // Body limits are enforced by the app (readBodyLimited: JSON 64 KiB, uploads 5 MiB + multipart
  // overhead, Content-Length checked first, chunked bodies cut off at the limit), so the client gets
  // the SPEC JSON 413. Bun's own limit (plain 413 without a body) is only a backstop. Bodies that a
  // handler does not read are not buffered (backpressure), so this high value does not cost memory.
  maxRequestBodySize: 1024 * 1024 * 1024,
  idleTimeout: 30,
  development: false,
  routes: {
    "/health": { GET: health },
    "/health/ready": { GET: ready },

    "/api/auth/register": { POST: pub(auth.register) },
    "/api/auth/login": { POST: pub(auth.login) },
    "/api/auth/refresh": { POST: authed(auth.refresh) },

    "/api/me": { GET: authed(me.getMe), PATCH: authed(me.patchMe) },
    "/api/me/password": { PUT: authed(me.changePassword) },
    "/api/me/avatar": { POST: authed(me.uploadAvatar) },
    "/api/me/bookmarks": { GET: authed(me.bookmarks) },
    "/api/me/likes": { GET: authed(me.likes) },
    "/api/me/export.pdf": { GET: authed(me.exportPdf) },

    "/api/users/suggestions": { GET: authed(users.suggestions) },
    "/api/users/by-username/:username": { GET: authed(users.getUserByUsername) },
    "/api/users/:id": { GET: authed(users.getUser) },
    "/api/users/:id/posts": { GET: authed(users.getUserPosts) },
    "/api/users/:id/followers": { GET: authed(users.getFollowers) },
    "/api/users/:id/following": { GET: authed(users.getFollowing) },
    "/api/users/:id/follow": { POST: authed(users.follow), DELETE: authed(users.unfollow) },
    "/api/users/:id/relationship": { GET: authed(users.relationship) },
    "/api/users/:id/mutuals": { GET: authed(users.mutuals) },
    "/api/users/:id/stats": { GET: authed(users.userStats) },
    "/api/users/:id/avatar": { GET: pub(users.getAvatar) },
    "/api/users/:id/identicon.png": { GET: pub(users.getIdenticon) },
    "/api/users/:id/activity.png": { GET: authed(users.getActivity) },

    "/api/posts": { POST: authed(posts.createPost) },
    "/api/posts/:id": { GET: authed(posts.getPostH), PATCH: authed(posts.patchPost), DELETE: authed(posts.deletePost) },
    "/api/posts/:id/like": { POST: authed(posts.likePost), DELETE: authed(posts.unlikePost) },
    "/api/posts/:id/likes": { GET: authed(posts.postLikers) },
    "/api/posts/:id/comments": { GET: authed(posts.listComments), POST: authed(posts.createComment) },
    "/api/comments/:id": { DELETE: authed(posts.deleteComment) },
    "/api/posts/:id/bookmark": { POST: authed(posts.bookmarkPost), DELETE: authed(posts.unbookmarkPost) },

    "/api/feed": { GET: authed(feed.feed) },
    "/api/feed/global": { GET: authed(feed.feedGlobal) },
    "/api/trending/posts": { GET: authed(feed.trendingPostsH) },
    "/api/search/posts": { GET: authed(feed.searchPostsH) },
    "/api/search/users": { GET: authed(feed.searchUsers) },
    "/api/hashtags/:tag/posts": { GET: authed(feed.hashtagPostsH) },
    "/api/trending/hashtags": { GET: authed(feed.trendingHashtags) },

    "/api/notifications": { GET: authed(notif.listNotifications) },
    "/api/notifications/unread-count": { GET: authed(notif.unreadCount) },
    "/api/notifications/read-all": { POST: authed(notif.readAll) },

    "/api/conversations": { GET: authed(msg.conversations) },
    "/api/conversations/:userId/messages": { GET: authed(msg.thread), POST: authed(msg.sendMessage) },
    "/api/conversations/:userId/read": { POST: authed(msg.markRead) },

    "/api/media": { POST: authed(media.uploadMedia) },
    "/api/media/:id": { GET: authed(media.getMedia) },
    "/api/media/:id/raw": { GET: pub(media.getMediaRaw) },
    "/api/media/:id/thumb": { GET: pub(media.getMediaThumb) },

    "/api/stats": { GET: authed(stats.stats) },
    "/api/leaderboard": { GET: authed(stats.leaderboard) },
  },
  fetch: NOT_FOUND_ROUTE,
  error: toErrorResponse,
});

let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  try {
    // Stop accepting and let in-flight requests finish (max 5 s), then close idle keep-alive sockets.
    await Promise.race([server.stop(), Bun.sleep(5000)]);
    await server.stop(true);
    await sql.close({ timeout: 5 });
    redis.close();
  } catch (err) {
    console.error(`[worker ${workerId}] shutdown error (${signal}):`, err);
  }
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
