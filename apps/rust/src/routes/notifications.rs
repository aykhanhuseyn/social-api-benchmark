use axum::extract::State;
use axum::response::Response;
use serde::Serialize;

use crate::auth::AuthUser;
use crate::error::AppResult;
use crate::extract::ListQuery;
use crate::models::{Notification, Paged, Ts, UserSummary, no_content, ok};
use crate::state::AppState;

/// `GET /api/notifications` — cursor = id.
pub async fn list(State(st): State<AppState>, AuthUser(me): AuthUser, q: ListQuery) -> AppResult<Response> {
    let client = st.pool.get().await?;
    let s = client
        .prepare_cached(
            "SELECT n.id, n.type, n.post_id, n.created_at, n.read_at IS NOT NULL AS read, \
                    u.id, u.username, u.display_name, u.avatar_key \
             FROM notifications n JOIN users u ON u.id = n.actor_id \
             WHERE n.user_id = $1 AND ($2::bigint IS NULL OR n.id < $2) \
             ORDER BY n.id DESC LIMIT $3",
        )
        .await?;
    let rows = client.query(&s, &[&me, &q.before, &q.limit]).await?;
    drop(client);
    let items = rows
        .iter()
        .map(|r| {
            Ok(Notification {
                id: r.try_get(0)?,
                kind: r.try_get(1)?,
                post_id: r.try_get(2)?,
                created_at: Ts(r.try_get(3)?),
                read: r.try_get(4)?,
                actor: UserSummary::from_row(r, 5)?,
            })
        })
        .collect::<AppResult<Vec<_>>>()?;
    ok(&Paged::new(items, q.limit, |n| n.id))
}

#[derive(Serialize)]
struct Count {
    count: i64,
}

/// `GET /api/notifications/unread-count`
pub async fn unread_count(State(st): State<AppState>, AuthUser(me): AuthUser) -> AppResult<Response> {
    let client = st.pool.get().await?;
    let s = client
        .prepare_cached("SELECT count(*) FROM notifications WHERE user_id = $1 AND read_at IS NULL")
        .await?;
    let row = client.query_one(&s, &[&me]).await?;
    ok(&Count { count: row.try_get(0)? })
}

/// `POST /api/notifications/read-all`
pub async fn read_all(State(st): State<AppState>, AuthUser(me): AuthUser) -> AppResult<Response> {
    let client = st.pool.get().await?;
    let s = client
        .prepare_cached("UPDATE notifications SET read_at = now() WHERE user_id = $1 AND read_at IS NULL")
        .await?;
    client.execute(&s, &[&me]).await?;
    Ok(no_content())
}
