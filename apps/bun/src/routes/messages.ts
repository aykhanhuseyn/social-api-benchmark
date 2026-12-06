/** Direct messages (#49-52). */
import { FK_VIOLATION, num, pgCode, sql } from "../db.ts";
import type { AuthedHandler } from "../handler.ts";
import { badRequest, json, noContent, notFound, paged, parsePage, pathId, query, readJson, reqText } from "../http.ts";
import { message, userSummary, type MessageRow, type UserSummaryRow } from "../models.ts";

interface ConversationRow extends MessageRow, Omit<UserSummaryRow, "id"> {
  user_id: string;
  unread_count: string | number;
}

export const conversations: AuthedHandler = async (_req, me) => {
  const rows = await sql<ConversationRow[]>`
    WITH mine AS (
      SELECT id, sender_id, recipient_id, body, created_at, read_at,
             CASE WHEN sender_id = ${me} THEN recipient_id ELSE sender_id END AS other_id
      FROM messages WHERE sender_id = ${me} OR recipient_id = ${me}
    ), last AS (
      SELECT DISTINCT ON (other_id) * FROM mine ORDER BY other_id, id DESC
    )
    SELECT l.id, l.sender_id, l.recipient_id, l.body, l.created_at, l.read_at,
           u.id AS user_id, u.username, u.display_name, u.avatar_key,
           (SELECT count(*) FROM messages m
             WHERE m.sender_id = l.other_id AND m.recipient_id = ${me} AND m.read_at IS NULL) AS unread_count
    FROM last l JOIN users u ON u.id = l.other_id
    ORDER BY l.id DESC LIMIT 50`;
  const items = rows.map((r) => ({
    user: userSummary({ id: r.user_id, username: r.username, display_name: r.display_name, avatar_key: r.avatar_key }),
    last_message: message(r),
    unread_count: num(r.unread_count),
  }));
  return json({ items });
};

export const thread: AuthedHandler = async (req, me) => {
  const other = pathId(req.params.userId);
  const { limit, before } = parsePage(query(req));
  const rows = await sql<MessageRow[]>`
    SELECT id, sender_id, recipient_id, body, created_at, read_at FROM messages
    WHERE ((sender_id = ${me} AND recipient_id = ${other}) OR (sender_id = ${other} AND recipient_id = ${me}))
      AND (${before}::bigint IS NULL OR id < ${before})
    ORDER BY id DESC LIMIT ${limit}`;
  return json(paged(rows.map(message), limit, (m) => m.id));
};

export const sendMessage: AuthedHandler = async (req, me) => {
  const other = pathId(req.params.userId);
  if (other === me) throw badRequest("cannot message yourself");
  const body = await readJson(req);
  const text = reqText(body, "body", 1, 1000);
  let rows: MessageRow[];
  try {
    rows = await sql<MessageRow[]>`
      INSERT INTO messages (sender_id, recipient_id, body) VALUES (${me}, ${other}, ${text})
      RETURNING id, sender_id, recipient_id, body, created_at, read_at`;
  } catch (err) {
    if (pgCode(err) === FK_VIOLATION) throw notFound("user not found");
    throw err;
  }
  return json(message(rows[0]!), 201);
};

export const markRead: AuthedHandler = async (req, me) => {
  const other = pathId(req.params.userId);
  await sql`UPDATE messages SET read_at = now() WHERE sender_id = ${other} AND recipient_id = ${me} AND read_at IS NULL`;
  return noContent();
};
