use axum::extract::State;
use axum::response::Response;
use serde::Serialize;

use super::cached;
use crate::auth::AuthUser;
use crate::error::AppResult;
use crate::models::{Items, Ts, UserFull, json_bytes};
use crate::state::AppState;

#[derive(Serialize)]
struct Stats {
    users: i64,
    posts: i64,
    comments: i64,
    likes: i64,
    follows: i64,
    generated_at: Ts,
}

/// `GET /api/stats` [cached]
pub async fn stats(State(st): State<AppState>, AuthUser(_me): AuthUser) -> Response {
    cached(&st, "cache:stats".to_owned(), 30, |st| async move {
        let client = st.pool.get().await?;
        let s = client
            .prepare_cached(
                "SELECT (SELECT count(*) FROM users), (SELECT count(*) FROM posts), (SELECT count(*) FROM comments), \
                        (SELECT count(*) FROM likes), (SELECT count(*) FROM follows)",
            )
            .await?;
        let r = client.query_one(&s, &[]).await?;
        drop(client);
        json_bytes(&Stats {
            users: r.try_get(0)?,
            posts: r.try_get(1)?,
            comments: r.try_get(2)?,
            likes: r.try_get(3)?,
            follows: r.try_get(4)?,
            generated_at: Ts(time::OffsetDateTime::now_utc()),
        })
    })
    .await
}

/// `GET /api/leaderboard` [cached] — top 20 by follower_count desc, id asc.
pub async fn leaderboard(State(st): State<AppState>, AuthUser(_me): AuthUser) -> Response {
    cached(&st, "cache:leaderboard".to_owned(), 60, |st| async move {
        let client = st.pool.get().await?;
        let s = client
            .prepare_cached(concat!(
                "SELECT ",
                user_cols!(),
                " FROM users ORDER BY follower_count DESC, id ASC LIMIT 20"
            ))
            .await?;
        let rows = client.query(&s, &[]).await?;
        drop(client);
        let items = rows.iter().map(|r| UserFull::from_row(r, false)).collect::<AppResult<Vec<_>>>()?;
        json_bytes(&Items { items })
    })
    .await
}
