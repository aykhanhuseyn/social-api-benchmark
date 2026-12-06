// Realistic social traffic: reads dominate, ~20% writes. One request per iteration.
import {
  call, makeOptions, summarize, weighted, pickUser, hotUserId, uniformUserId, otherUserId,
  postId, tag, word, sentence,
} from "./lib.js";

const E = [
  ["home_feed", 20, (u) => call("home_feed", "GET", "/api/feed", { token: u.token })],
  ["get_post", 10, (u) => call("get_post", "GET", `/api/posts/${postId()}`, { token: u.token })],
  ["get_user", 10, (u) => call("get_user", "GET", `/api/users/${hotUserId()}`, { token: u.token })],
  ["user_posts", 7, (u) => call("user_posts", "GET", `/api/users/${hotUserId()}/posts`, { token: u.token })],
  ["post_comments", 7, (u) => call("post_comments", "GET", `/api/posts/${postId()}/comments`, { token: u.token })],
  ["global_feed", 5, (u) => call("global_feed", "GET", "/api/feed/global", { token: u.token })],
  ["trending_posts", 3, (u) => call("trending_posts", "GET", "/api/trending/posts", { token: u.token })],
  ["trending_hashtags", 3, (u) => call("trending_hashtags", "GET", "/api/trending/hashtags", { token: u.token })],
  ["search_posts", 3, (u) => call("search_posts", "GET", `/api/search/posts?q=${word()}`, { token: u.token })],
  ["hashtag_posts", 3, (u) => call("hashtag_posts", "GET", `/api/hashtags/${tag()}/posts`, { token: u.token })],
  ["notifications", 4, (u) => call("notifications", "GET", "/api/notifications", { token: u.token })],
  ["unread_count", 3, (u) => call("unread_count", "GET", "/api/notifications/unread-count", { token: u.token })],
  ["conversations", 2, (u) => call("conversations", "GET", "/api/conversations", { token: u.token })],
  ["suggestions", 2, (u) => call("suggestions", "GET", "/api/users/suggestions", { token: u.token })],
  ["like_unlike", 5, (u) =>
    Math.random() < 0.5
      ? call("like_unlike", "POST", `/api/posts/${postId()}/like`, { token: u.token, expect: 204 })
      : call("like_unlike", "DELETE", `/api/posts/${postId()}/like`, { token: u.token, expect: 204 })],
  ["create_post", 3, (u) => call("create_post", "POST", "/api/posts", { token: u.token, json: { body: sentence(10) }, expect: 201 })],
  ["create_comment", 3, (u) => call("create_comment", "POST", `/api/posts/${postId()}/comments`, { token: u.token, json: { body: sentence(5) }, expect: 201 })],
  ["follow", 2, (u) =>
    Math.random() < 0.5
      ? call("follow", "POST", `/api/users/${otherUserId(u.id)}/follow`, { token: u.token, expect: 204 })
      : call("follow", "DELETE", `/api/users/${otherUserId(u.id)}/follow`, { token: u.token, expect: 204 })],
  ["send_message", 2, (u) => call("send_message", "POST", `/api/conversations/${otherUserId(u.id)}/messages`, { token: u.token, json: { body: sentence(6) }, expect: 201 })],
  ["identicon", 2, () => call("identicon", "GET", `/api/users/${uniformUserId()}/identicon.png`)],
  ["user_stats", 2, (u) => call("user_stats", "GET", `/api/users/${hotUserId()}/stats`, { token: u.token })],
];
const pick = weighted(E);

export const options = makeOptions(E.map((e) => e[0]));

export default function () {
  pick()[2](pickUser());
}

export function handleSummary(data) {
  return summarize("mixed", data);
}
