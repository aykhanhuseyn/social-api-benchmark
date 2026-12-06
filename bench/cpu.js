// CPU-heavy endpoints: PNG encoding, image decode/resize/encode, PDF generation.
// Needs bench/fixtures/photo.jpg (800×600 JPEG, ~100 KB): `bun bench/tools.ts fixtures` (run.sh does it).
import http from "k6/http";
import { call, makeOptions, summarize, weighted, pickUser, uniformUserId } from "./lib.js";

const PHOTO = open("./fixtures/photo.jpg", "b");

const E = [
  ["identicon", 30, () => call("identicon", "GET", `/api/users/${uniformUserId()}/identicon.png`)],
  ["activity_png", 25, (u) => call("activity_png", "GET", `/api/users/${uniformUserId()}/activity.png`, { token: u.token })],
  ["media_upload", 20, (u) =>
    call("media_upload", "POST", "/api/media", { token: u.token, body: { file: http.file(PHOTO, "photo.jpg", "image/jpeg") }, expect: 201 })],
  ["export_pdf", 15, (u) => call("export_pdf", "GET", "/api/me/export.pdf", { token: u.token })],
  ["avatar_upload", 10, (u) =>
    call("avatar_upload", "POST", "/api/me/avatar", { token: u.token, body: { file: http.file(PHOTO, "photo.jpg", "image/jpeg") } })],
];
const pick = weighted(E);

export const options = makeOptions(E.map((e) => e[0]));

export default function () {
  pick()[2](pickUser());
}

export function handleSummary(data) {
  return summarize("cpu", data);
}
