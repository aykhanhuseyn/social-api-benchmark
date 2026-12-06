import { pingRedis } from "../cache.ts";
import { sql } from "../db.ts";
import { headBucket } from "../storage.ts";

const OK = JSON.stringify({ status: "ok" });
const UNAVAILABLE = JSON.stringify({ status: "unavailable" });
const H = { "Content-Type": "application/json;charset=utf-8" };

/** GET /health — no I/O. */
export function health(): Response {
  return new Response(OK, { headers: H });
}

async function dbOk(): Promise<boolean> {
  try {
    await sql`SELECT 1`;
    return true;
  } catch {
    return false;
  }
}

/** GET /health/ready — DB SELECT 1, Redis PING, S3 head-bucket. */
export async function ready(): Promise<Response> {
  const [db, redis, s3] = await Promise.all([dbOk(), pingRedis(), headBucket()]);
  return db && redis && s3 ? new Response(OK, { headers: H }) : new Response(UNAVAILABLE, { status: 503, headers: H });
}
