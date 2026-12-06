// Redis cache path + JWT verification: every endpoint here is cached (SPEC §6).
// Hot user ids 1..1000 so almost every request is a cache HIT after the first seconds.
import { call, makeOptions, summarize, weighted, pickUser } from "./lib.js";

const hot = () => 1 + Math.floor(Math.random() * 1000);

const E = [
  ["get_user", 40, (u) => call("get_user", "GET", `/api/users/${hot()}`, { token: u.token })],
  ["user_stats", 15, (u) => call("user_stats", "GET", `/api/users/${hot()}/stats`, { token: u.token })],
  ["leaderboard", 15, (u) => call("leaderboard", "GET", "/api/leaderboard", { token: u.token })],
  ["trending_posts", 15, (u) => call("trending_posts", "GET", "/api/trending/posts", { token: u.token })],
  ["trending_hashtags", 15, (u) => call("trending_hashtags", "GET", "/api/trending/hashtags", { token: u.token })],
];
const pick = weighted(E);

export const options = makeOptions(E.map((e) => e[0]));

export default function () {
  pick()[2](pickUser());
}

export function handleSummary(data) {
  return summarize("cached", data);
}
