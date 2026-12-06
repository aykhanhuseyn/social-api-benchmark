/** Notifications (#46-48). */
import { num, sql } from "../db.ts";
import type { AuthedHandler } from "../handler.ts";
import { isoReq, json, noContent, paged, parsePage, query } from "../http.ts";
import { userSummary, type UserSummaryRow } from "../models.ts";

interface NotificationRow extends UserSummaryRow {
  notification_id: string;
  type: string;
  post_id: string | null;
  created_at: Date;
  read: boolean;
}

export const listNotifications: AuthedHandler = async (req, me) => {
  const { limit, before } = parsePage(query(req));
  const rows = await sql<NotificationRow[]>`
    SELECT n.id AS notification_id, n.type, n.post_id, n.created_at, n.read_at IS NOT NULL AS read,
           u.id, u.username, u.display_name, u.avatar_key
    FROM notifications n JOIN users u ON u.id = n.actor_id
    WHERE n.user_id = ${me} AND (${before}::bigint IS NULL OR n.id < ${before})
    ORDER BY n.id DESC LIMIT ${limit}`;
  const items = rows.map((r) => ({
    id: num(r.notification_id),
    type: r.type,
    actor: userSummary(r),
    post_id: r.post_id === null ? null : num(r.post_id),
    created_at: isoReq(r.created_at),
    read: r.read === true,
  }));
  return json(paged(items, limit, (n) => n.id));
};

export const unreadCount: AuthedHandler = async (_req, me) => {
  const rows = await sql<{ count: string }[]>`SELECT count(*) AS count FROM notifications WHERE user_id = ${me} AND read_at IS NULL`;
  return json({ count: num(rows[0]!.count) });
};

export const readAll: AuthedHandler = async (_req, me) => {
  await sql`UPDATE notifications SET read_at = now() WHERE user_id = ${me} AND read_at IS NULL`;
  return noContent();
};

