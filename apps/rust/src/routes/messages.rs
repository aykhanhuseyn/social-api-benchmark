use axum::extract::State;
use axum::http::StatusCode;
use axum::response::Response;
use serde::{Deserialize, Serialize};

use crate::auth::AuthUser;
use crate::error::{AppError, AppResult, is_fk_violation};
use crate::extract::{JsonBody, ListQuery, PathId, trimmed_text};
use crate::models::{Items, Message, Paged, Ts, UserSummary, json, no_content, ok};
use crate::state::AppState;

#[derive(Serialize)]
struct Conversation {
    user: UserSummary,
    last_message: Message,
    unread_count: i64,
}

/// `GET /api/conversations` — newest conversation first, max 50.
pub async fn conversations(State(st): State<AppState>, AuthUser(me): AuthUser) -> AppResult<Response> {
    let client = st.pool.get().await?;
    let s = client
        .prepare_cached(
            "WITH mine AS ( \
               SELECT id, sender_id, recipient_id, body, created_at, read_at, \
                      CASE WHEN sender_id = $1 THEN recipient_id ELSE sender_id END AS other_id \
               FROM messages WHERE sender_id = $1 OR recipient_id = $1 \
             ), last AS ( \
               SELECT DISTINCT ON (other_id) * FROM mine ORDER BY other_id, id DESC \
             ) \
             SELECT l.id, l.sender_id, l.recipient_id, l.body, l.created_at, l.read_at, \
                    u.id AS user_id, u.username, u.display_name, u.avatar_key, \
                    (SELECT count(*) FROM messages m \
                      WHERE m.sender_id = l.other_id AND m.recipient_id = $1 AND m.read_at IS NULL) AS unread_count \
             FROM last l JOIN users u ON u.id = l.other_id \
             ORDER BY l.id DESC LIMIT 50",
        )
        .await?;
    let rows = client.query(&s, &[&me]).await?;
    drop(client);
    let items = rows
        .iter()
        .map(|r| {
            Ok(Conversation {
                last_message: Message::from_row(r)?,
                user: UserSummary::from_row(r, 6)?,
                unread_count: r.try_get(10)?,
            })
        })
        .collect::<AppResult<Vec<_>>>()?;
    ok(&Items { items })
}

/// `GET /api/conversations/{userId}/messages` — cursor = id.
pub async fn thread(
    State(st): State<AppState>,
    AuthUser(me): AuthUser,
    PathId(other): PathId,
    q: ListQuery,
) -> AppResult<Response> {
    let client = st.pool.get().await?;
    let s = client
        .prepare_cached(
            "SELECT id, sender_id, recipient_id, body, created_at, read_at FROM messages \
             WHERE ((sender_id = $1 AND recipient_id = $2) OR (sender_id = $2 AND recipient_id = $1)) \
               AND ($3::bigint IS NULL OR id < $3) \
             ORDER BY id DESC LIMIT $4",
        )
        .await?;
    let rows = client.query(&s, &[&me, &other, &q.before, &q.limit]).await?;
    drop(client);
    let items = rows.iter().map(Message::from_row).collect::<AppResult<Vec<_>>>()?;
    ok(&Paged::new(items, q.limit, |m| m.id))
}

#[derive(Deserialize)]
pub struct SendReq {
    body: Option<String>,
}

/// `POST /api/conversations/{userId}/messages`
pub async fn send(
    State(st): State<AppState>,
    AuthUser(me): AuthUser,
    PathId(other): PathId,
    JsonBody(req): JsonBody<SendReq>,
) -> AppResult<Response> {
    let body = trimmed_text(req.body, "body", 1, 1000)?;
    if other == me {
        return Err(AppError::bad_request("cannot message yourself"));
    }
    let client = st.pool.get().await?;
    let s = client
        .prepare_cached(
            "INSERT INTO messages (sender_id, recipient_id, body) VALUES ($1, $2, $3) RETURNING id, created_at",
        )
        .await?;
    let row = match client.query_one(&s, &[&me, &other, &body]).await {
        Ok(r) => r,
        Err(e) if is_fk_violation(&e) => return Err(AppError::not_found("user not found")),
        Err(e) => return Err(e.into()),
    };
    let msg = Message {
        id: row.try_get(0)?,
        sender_id: me,
        recipient_id: other,
        body,
        created_at: Ts(row.try_get(1)?),
        read_at: None,
    };
    json(StatusCode::CREATED, &msg)
}

/// `POST /api/conversations/{userId}/read`
pub async fn mark_read(State(st): State<AppState>, AuthUser(me): AuthUser, PathId(other): PathId) -> AppResult<Response> {
    let client = st.pool.get().await?;
    let s = client
        .prepare_cached(
            "UPDATE messages SET read_at = now() WHERE sender_id = $1 AND recipient_id = $2 AND read_at IS NULL",
        )
        .await?;
    client.execute(&s, &[&other, &me]).await?;
    Ok(no_content())
}
