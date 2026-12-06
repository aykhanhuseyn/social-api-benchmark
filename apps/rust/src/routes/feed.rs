use axum::extract::State;
use axum::response::Response;

use super::cached;
use super::posts::{PostList, list_posts};
use crate::auth::AuthUser;
use crate::error::AppResult;
use crate::extract::ListQuery;
use crate::models::{Items, Post, json_bytes};
use crate::state::AppState;

/// `GET /api/feed` — my posts + posts of users I follow.
pub async fn home(State(st): State<AppState>, AuthUser(me): AuthUser, q: ListQuery) -> AppResult<Response> {
    list_posts(&st, PostList::Home, me, &q).await
}

/// `GET /api/feed/global`
pub async fn global(State(st): State<AppState>, AuthUser(me): AuthUser, q: ListQuery) -> AppResult<Response> {
    list_posts(&st, PostList::Global, me, &q).await
}

/// `GET /api/trending/posts` [cached] — PublicPost, top 20 by likes in the last 7 days.
pub async fn trending_posts(State(st): State<AppState>, AuthUser(_me): AuthUser) -> Response {
    cached(&st, "cache:trending:posts".to_owned(), 30, |st| async move {
        let client = st.pool.get().await?;
        let s = client
            .prepare_cached(
                "SELECT p.id, p.body, p.created_at, p.updated_at, p.like_count, p.comment_count, \
                 u.id AS author_id, u.username, u.display_name, u.avatar_key, \
                 m.id AS media_id, m.width AS media_width, m.height AS media_height \
                 FROM posts p JOIN users u ON u.id = p.user_id LEFT JOIN media m ON m.id = p.media_id \
                 WHERE p.created_at > now() - interval '7 days' \
                 ORDER BY p.like_count DESC, p.id DESC LIMIT 20",
            )
            .await?;
        let rows = client.query(&s, &[]).await?;
        drop(client);
        json_bytes(&Items { items: Post::from_rows(&rows, false)? })
    })
    .await
}
