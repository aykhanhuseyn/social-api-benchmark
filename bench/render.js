// Pure server-side rendering, no object storage: PNG generation (identicon, activity chart) and PDF export.
// Isolates each app's CPU throughput from MinIO / disk behaviour (the cpu workload includes uploads).
import { call, makeOptions, summarize, weighted, pickUser, uniformUserId } from "./lib.js";

const E = [
  ["identicon", 40, () => call("identicon", "GET", `/api/users/${uniformUserId()}/identicon.png`)],
  ["activity_png", 35, (u) => call("activity_png", "GET", `/api/users/${uniformUserId()}/activity.png`, { token: u.token })],
  ["export_pdf", 25, (u) => call("export_pdf", "GET", "/api/me/export.pdf", { token: u.token })],
];
const pick = weighted(E);

export const options = makeOptions(E.map((e) => e[0]));

export default function () {
  pick()[2](pickUser());
}

export function handleSummary(data) {
  return summarize("render", data);
}
