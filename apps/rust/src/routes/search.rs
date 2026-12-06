use axum::extract::State;
use axum::response::Response;
use serde::Serialize;

use super::cached;
use super::posts::{PostList, list_posts};
use crate::auth::AuthUser;
use crate::error::{AppError, AppResult};
use crate::extract::{ListQuery, PathStr, is_word};
use crate::models::{Items, UserSummary, json_bytes, ok};
use crate::state::AppState;

/// `GET /api/search/posts?q=` — full text, q 1..100 chars.
pub async fn posts(State(st): State<AppState>, AuthUser(me): AuthUser, q: ListQuery) -> AppResult<Response> {
    let text = q.q.as_deref().unwrap_or_default();
    let n = text.chars().count();
    if n == 0 || n > 100 {
        return Err(AppError::bad_request("q must be 1..100 characters"));
    }
    list_posts(&st, PostList::Search(text), me, &q).await
}

/// LIKE-escape `\`, `_` and `%` (q is already restricted to [A-Za-z0-9_]).
fn like_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 4);
    for c in s.chars() {
        if matches!(c, '\\' | '_' | '%') {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

/// `GET /api/search/users?q=` — username prefix, max 20.
pub async fn users(State(st): State<AppState>, AuthUser(_me): AuthUser, q: ListQuery) -> AppResult<Response> {
    let text = q.q.as_deref().unwrap_or_default();
    if !is_word(text, 1, 30) {
        return Err(AppError::bad_request("q must match ^[A-Za-z0-9_]{1,30}$"));
    }
    let pattern = like_escape(text);
    let client = st.pool.get().await?;
    let s = client
        .prepare_cached(
            "SELECT id, username, display_name, avatar_key FROM users \
             WHERE lower(username) LIKE lower($1) || '%' ORDER BY lower(username) LIMIT 20",
        )
        .await?;
    let rows = client.query(&s, &[&pattern]).await?;
    drop(client);
    let items = rows.iter().map(|r| UserSummary::from_row(r, 0)).collect::<AppResult<Vec<_>>>()?;
    ok(&Items { items })
}

/// `GET /api/hashtags/{tag}/posts`
pub async fn hashtag_posts(
    State(st): State<AppState>,
    AuthUser(me): AuthUser,
    PathStr(tag): PathStr,
    q: ListQuery,
) -> AppResult<Response> {
    if !is_word(&tag, 1, 50) {
        return Err(AppError::bad_request("tag must match ^[A-Za-z0-9_]{1,50}$"));
    }
    let tag = tag.to_ascii_lowercase();
    list_posts(&st, PostList::Hashtag(&tag), me, &q).await
}

#[derive(Serialize)]
struct TagPosts {
    tag: String,
    post_count: i64,
}

/// `GET /api/trending/hashtags` [cached] — top 10 in the last 7 days.
pub async fn trending_hashtags(State(st): State<AppState>, AuthUser(_me): AuthUser) -> Response {
    cached(&st, "cache:trending:hashtags".to_owned(), 60, |st| async move {
        let client = st.pool.get().await?;
        let s = client
            .prepare_cached(
                "SELECT h.tag, count(*) AS post_count \
                 FROM post_hashtags ph JOIN posts p ON p.id = ph.post_id JOIN hashtags h ON h.id = ph.hashtag_id \
                 WHERE p.created_at > now() - interval '7 days' \
                 GROUP BY h.tag ORDER BY post_count DESC, h.tag ASC LIMIT 10",
            )
            .await?;
        let rows = client.query(&s, &[]).await?;
        drop(client);
        let items = rows
            .iter()
            .map(|r| Ok(TagPosts { tag: r.try_get(0)?, post_count: r.try_get(1)? }))
            .collect::<AppResult<Vec<_>>>()?;
        json_bytes(&Items { items })
    })
    .await
}

#[cfg(test)]
mod tests {
    #[test]
    fn escape() {
        assert_eq!(super::like_escape("a_b\\%"), "a\\_b\\\\\\%");
    }
}
