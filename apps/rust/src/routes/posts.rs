use std::collections::BTreeSet;
use std::sync::LazyLock;

use axum::extract::State;
use axum::http::StatusCode;
use axum::response::Response;
use deadpool_postgres::{GenericClient, Transaction};
use regex::Regex;
use serde::Deserialize;

use crate::auth::AuthUser;
use crate::error::{AppError, AppResult, is_fk_violation};
use crate::extract::{JsonBody, ListQuery, PathId, trimmed_text};
use crate::models::{Comment, Paged, Post, UserSummary, json, no_content, ok};
use crate::state::AppState;

// ------------------------------------------------------------------ SQL (SPEC §8)

const SQL_GET: &str = concat!(post_select!(), "WHERE p.id = $2");
// Home feed (SPEC §8 fan-in): newest $3 post ids per followed user (and me) via posts_user_id, then merge.
const SQL_HOME: &str = "SELECT p.id, p.body, p.created_at, p.updated_at, p.like_count, p.comment_count, \
     u.id AS author_id, u.username, u.display_name, u.avatar_key, \
     m.id AS media_id, m.width AS media_width, m.height AS media_height, \
     EXISTS (SELECT 1 FROM likes l WHERE l.post_id = p.id AND l.user_id = $1) AS liked_by_me, \
     EXISTS (SELECT 1 FROM bookmarks b WHERE b.post_id = p.id AND b.user_id = $1) AS bookmarked_by_me \
     FROM (SELECT fp.id FROM (SELECT $1::bigint AS uid UNION ALL SELECT followee_id FROM follows WHERE follower_id = $1) f \
       CROSS JOIN LATERAL (SELECT id FROM posts WHERE user_id = f.uid AND ($2::bigint IS NULL OR id < $2) \
         ORDER BY id DESC LIMIT $3) fp \
       ORDER BY fp.id DESC LIMIT $3) ids \
     JOIN posts p ON p.id = ids.id JOIN users u ON u.id = p.user_id LEFT JOIN media m ON m.id = p.media_id \
     ORDER BY p.id DESC";
const SQL_GLOBAL: &str = concat!(post_select!(), "WHERE ($2::bigint IS NULL OR p.id < $2) ORDER BY p.id DESC LIMIT $3");
const SQL_USER: &str = concat!(
    post_select!(),
    "WHERE p.user_id = $2 AND ($3::bigint IS NULL OR p.id < $3) ORDER BY p.id DESC LIMIT $4"
);
const SQL_SEARCH: &str = concat!(
    post_select!(),
    "WHERE p.search @@ plainto_tsquery('english', $2) AND ($3::bigint IS NULL OR p.id < $3) ORDER BY p.id DESC LIMIT $4"
);
const SQL_HASHTAG: &str = concat!(
    post_select!(),
    "JOIN post_hashtags ph ON ph.post_id = p.id JOIN hashtags h ON h.id = ph.hashtag_id \
     WHERE h.tag = $2 AND ($3::bigint IS NULL OR p.id < $3) ORDER BY p.id DESC LIMIT $4"
);
const SQL_LIKES: &str = concat!(
    post_select!(),
    "JOIN likes lk ON lk.post_id = p.id WHERE lk.user_id = $1 AND ($2::bigint IS NULL OR p.id < $2) \
     ORDER BY p.id DESC LIMIT $3"
);
const SQL_BOOKMARKS: &str = concat!(
    post_select!(),
    "JOIN bookmarks bk ON bk.post_id = p.id WHERE bk.user_id = $1 AND ($2::bigint IS NULL OR p.id < $2) \
     ORDER BY p.id DESC LIMIT $3"
);
const SQL_INSERT_TAGS: &str = "WITH t AS (INSERT INTO hashtags (tag) SELECT unnest($2::text[]) \
     ON CONFLICT (tag) DO UPDATE SET tag = EXCLUDED.tag RETURNING id) \
     INSERT INTO post_hashtags (post_id, hashtag_id) SELECT $1, id FROM t";

pub enum PostList<'a> {
    Home,
    Global,
    User(i64),
    Search(&'a str),
    Hashtag(&'a str),
    Likes,
    Bookmarks,
}

/// All `Post[]` [paged] endpoints; cursor = post id.
pub async fn list_posts(st: &AppState, kind: PostList<'_>, me: i64, q: &ListQuery) -> AppResult<Response> {
    let client = st.pool.get().await?;
    let rows = match kind {
        PostList::Home | PostList::Global | PostList::Likes | PostList::Bookmarks => {
            let sql = match kind {
                PostList::Home => SQL_HOME,
                PostList::Global => SQL_GLOBAL,
                PostList::Likes => SQL_LIKES,
                _ => SQL_BOOKMARKS,
            };
            let s = client.prepare_cached(sql).await?;
            client.query(&s, &[&me, &q.before, &q.limit]).await?
        }
        PostList::User(uid) => {
            let s = client.prepare_cached(SQL_USER).await?;
            client.query(&s, &[&me, &uid, &q.before, &q.limit]).await?
        }
        PostList::Search(text) | PostList::Hashtag(text) => {
            let sql = if matches!(kind, PostList::Search(_)) { SQL_SEARCH } else { SQL_HASHTAG };
            let s = client.prepare_cached(sql).await?;
            client.query(&s, &[&me, &text, &q.before, &q.limit]).await?
        }
    };
    drop(client);
    let items = Post::from_rows(&rows, true)?;
    ok(&Paged::new(items, q.limit, |p| p.id))
}

async fn fetch_post<C: GenericClient>(client: &C, me: i64, id: i64) -> AppResult<Option<Post>> {
    let s = client.prepare_cached(SQL_GET).await?;
    match client.query_opt(&s, &[&me, &id]).await? {
        Some(row) => Ok(Some(Post::from_row(&row, true)?)),
        None => Ok(None),
    }
}

// ------------------------------------------------------------------ hashtags (SPEC §5)

static HASHTAG_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"#([A-Za-z0-9_]{1,50})").expect("valid regex"));

/// Lower-case, unique, sorted ascending, first 10.
pub fn parse_hashtags(body: &str) -> Vec<String> {
    let set: BTreeSet<String> =
        HASHTAG_RE.captures_iter(body).filter_map(|c| c.get(1)).map(|m| m.as_str().to_ascii_lowercase()).collect();
    set.into_iter().take(10).collect()
}

async fn insert_tags(tx: &Transaction<'_>, post_id: i64, tags: &[String]) -> AppResult<()> {
    if tags.is_empty() {
        return Ok(());
    }
    let s = tx.prepare_cached(SQL_INSERT_TAGS).await?;
    tx.execute(&s, &[&post_id, &tags]).await?;
    Ok(())
}

// ------------------------------------------------------------------ handlers

#[derive(Deserialize)]
pub struct CreatePost {
    body: Option<String>,
    media_id: Option<i64>,
}

#[derive(Deserialize)]
pub struct BodyReq {
    body: Option<String>,
}

/// `POST /api/posts`
pub async fn create(
    State(st): State<AppState>,
    AuthUser(me): AuthUser,
    JsonBody(req): JsonBody<CreatePost>,
) -> AppResult<Response> {
    let body = trimmed_text(req.body, "body", 1, 500)?;
    let tags = parse_hashtags(&body);
    let mut client = st.pool.get().await?;
    let tx = client.transaction().await?;
    if let Some(mid) = req.media_id {
        let s = tx.prepare_cached("SELECT 1 FROM media WHERE id = $1 AND user_id = $2").await?;
        if tx.query_opt(&s, &[&mid, &me]).await?.is_none() {
            return Err(AppError::bad_request("media_id does not belong to you"));
        }
    }
    let s = tx
        .prepare_cached("INSERT INTO posts (user_id, body, media_id) VALUES ($1, $2, $3) RETURNING id, created_at")
        .await?;
    let id: i64 = tx.query_one(&s, &[&me, &body, &req.media_id]).await?.try_get(0)?;
    insert_tags(&tx, id, &tags).await?;
    tx.commit().await?;
    let post = fetch_post(&client, me, id).await?.ok_or_else(|| AppError::internal("created post vanished"))?;
    json(StatusCode::CREATED, &post)
}

/// `GET /api/posts/{id}`
pub async fn get_post(State(st): State<AppState>, AuthUser(me): AuthUser, PathId(id): PathId) -> AppResult<Response> {
    let client = st.pool.get().await?;
    let post = fetch_post(&client, me, id).await?.ok_or_else(|| AppError::not_found("post not found"))?;
    ok(&post)
}

/// 0 rows affected by an owner-scoped write: 404 if the row is missing, else 403.
async fn missing_or_forbidden<C: GenericClient>(client: &C, exists_sql: &str, id: i64) -> AppError {
    let found = match client.prepare_cached(exists_sql).await {
        Ok(s) => client.query_opt(&s, &[&id]).await.map(|r| r.is_some()),
        Err(e) => Err(e),
    };
    match found {
        Ok(true) => AppError::forbidden("not the owner"),
        Ok(false) => AppError::not_found("not found"),
        Err(e) => e.into(),
    }
}

/// `PATCH /api/posts/{id}`
pub async fn edit(
    State(st): State<AppState>,
    AuthUser(me): AuthUser,
    PathId(id): PathId,
    JsonBody(req): JsonBody<BodyReq>,
) -> AppResult<Response> {
    let body = trimmed_text(req.body, "body", 1, 500)?;
    let tags = parse_hashtags(&body);
    let mut client = st.pool.get().await?;
    let tx = client.transaction().await?;
    let s = tx.prepare_cached("UPDATE posts SET body = $2, updated_at = now() WHERE id = $1 AND user_id = $3").await?;
    if tx.execute(&s, &[&id, &body, &me]).await? == 0 {
        return Err(missing_or_forbidden(&tx, "SELECT user_id FROM posts WHERE id = $1", id).await);
    }
    let s = tx.prepare_cached("DELETE FROM post_hashtags WHERE post_id = $1").await?;
    tx.execute(&s, &[&id]).await?;
    insert_tags(&tx, id, &tags).await?;
    tx.commit().await?;
    let post = fetch_post(&client, me, id).await?.ok_or_else(|| AppError::not_found("post not found"))?;
    ok(&post)
}

/// `DELETE /api/posts/{id}`
pub async fn remove(State(st): State<AppState>, AuthUser(me): AuthUser, PathId(id): PathId) -> AppResult<Response> {
    let client = st.pool.get().await?;
    let s = client.prepare_cached("DELETE FROM posts WHERE id = $1 AND user_id = $2").await?;
    if client.execute(&s, &[&id, &me]).await? == 0 {
        return Err(missing_or_forbidden(&client, "SELECT user_id FROM posts WHERE id = $1", id).await);
    }
    Ok(no_content())
}

/// `POST /api/posts/{id}/like`
pub async fn like(State(st): State<AppState>, AuthUser(me): AuthUser, PathId(id): PathId) -> AppResult<Response> {
    let mut client = st.pool.get().await?;
    let tx = client.transaction().await?;
    let s = tx
        .prepare_cached("INSERT INTO likes (user_id, post_id) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING post_id")
        .await?;
    match tx.query_opt(&s, &[&me, &id]).await {
        Ok(Some(_)) => {
            let n = tx
                .prepare_cached(
                    "INSERT INTO notifications (user_id, actor_id, type, post_id) \
                     SELECT p.user_id, $1, 'like', p.id FROM posts p WHERE p.id = $2 AND p.user_id <> $1",
                )
                .await?;
            tx.execute(&n, &[&me, &id]).await?;
        }
        Ok(None) => {}
        Err(e) if is_fk_violation(&e) => return Err(AppError::not_found("post not found")),
        Err(e) => return Err(e.into()),
    }
    tx.commit().await?;
    Ok(no_content())
}

/// `DELETE /api/posts/{id}/like`
pub async fn unlike(State(st): State<AppState>, AuthUser(me): AuthUser, PathId(id): PathId) -> AppResult<Response> {
    let client = st.pool.get().await?;
    let s = client.prepare_cached("DELETE FROM likes WHERE user_id = $1 AND post_id = $2").await?;
    client.execute(&s, &[&me, &id]).await?;
    Ok(no_content())
}

/// `GET /api/posts/{id}/likes` — cursor = user id.
pub async fn likers(
    State(st): State<AppState>,
    AuthUser(_me): AuthUser,
    PathId(id): PathId,
    q: ListQuery,
) -> AppResult<Response> {
    let client = st.pool.get().await?;
    let s = client
        .prepare_cached(
            "SELECT u.id, u.username, u.display_name, u.avatar_key FROM likes l JOIN users u ON u.id = l.user_id \
             WHERE l.post_id = $1 AND ($2::bigint IS NULL OR l.user_id < $2) ORDER BY l.user_id DESC LIMIT $3",
        )
        .await?;
    let rows = client.query(&s, &[&id, &q.before, &q.limit]).await?;
    drop(client);
    let items = rows.iter().map(|r| UserSummary::from_row(r, 0)).collect::<AppResult<Vec<_>>>()?;
    ok(&Paged::new(items, q.limit, |u| u.id))
}

/// `GET /api/posts/{id}/comments` — cursor = comment id.
pub async fn comments(
    State(st): State<AppState>,
    AuthUser(_me): AuthUser,
    PathId(id): PathId,
    q: ListQuery,
) -> AppResult<Response> {
    let client = st.pool.get().await?;
    let s = client
        .prepare_cached(
            "SELECT c.id, c.post_id, c.body, c.created_at, u.id, u.username, u.display_name, u.avatar_key \
             FROM comments c JOIN users u ON u.id = c.user_id \
             WHERE c.post_id = $1 AND ($2::bigint IS NULL OR c.id < $2) ORDER BY c.id DESC LIMIT $3",
        )
        .await?;
    let rows = client.query(&s, &[&id, &q.before, &q.limit]).await?;
    drop(client);
    let items = rows.iter().map(Comment::from_row).collect::<AppResult<Vec<_>>>()?;
    ok(&Paged::new(items, q.limit, |c| c.id))
}

/// `POST /api/posts/{id}/comments`
pub async fn add_comment(
    State(st): State<AppState>,
    AuthUser(me): AuthUser,
    PathId(id): PathId,
    JsonBody(req): JsonBody<BodyReq>,
) -> AppResult<Response> {
    let body = trimmed_text(req.body, "body", 1, 300)?;
    let mut client = st.pool.get().await?;
    let tx = client.transaction().await?;
    let s = tx
        .prepare_cached(
            "WITH c AS (INSERT INTO comments (post_id, user_id, body) VALUES ($1, $2, $3) \
             RETURNING id, post_id, body, created_at) \
             SELECT c.id, c.post_id, c.body, c.created_at, u.id, u.username, u.display_name, u.avatar_key \
             FROM c JOIN users u ON u.id = $2",
        )
        .await?;
    let row = match tx.query_one(&s, &[&id, &me, &body]).await {
        Ok(r) => r,
        Err(e) if is_fk_violation(&e) => return Err(AppError::not_found("post not found")),
        Err(e) => return Err(e.into()),
    };
    let comment = Comment::from_row(&row)?;
    let n = tx
        .prepare_cached(
            "INSERT INTO notifications (user_id, actor_id, type, post_id) \
             SELECT p.user_id, $1, 'comment', p.id FROM posts p WHERE p.id = $2 AND p.user_id <> $1",
        )
        .await?;
    tx.execute(&n, &[&me, &id]).await?;
    tx.commit().await?;
    json(StatusCode::CREATED, &comment)
}

/// `DELETE /api/comments/{id}` — comment author or post author.
pub async fn delete_comment(
    State(st): State<AppState>,
    AuthUser(me): AuthUser,
    PathId(id): PathId,
) -> AppResult<Response> {
    let client = st.pool.get().await?;
    let s = client
        .prepare_cached(
            "DELETE FROM comments c USING posts p \
             WHERE c.id = $1 AND p.id = c.post_id AND (c.user_id = $2 OR p.user_id = $2)",
        )
        .await?;
    if client.execute(&s, &[&id, &me]).await? == 0 {
        return Err(missing_or_forbidden(&client, "SELECT 1 FROM comments WHERE id = $1", id).await);
    }
    Ok(no_content())
}

/// `POST /api/posts/{id}/bookmark`
pub async fn bookmark(State(st): State<AppState>, AuthUser(me): AuthUser, PathId(id): PathId) -> AppResult<Response> {
    let client = st.pool.get().await?;
    let s = client
        .prepare_cached("INSERT INTO bookmarks (user_id, post_id) VALUES ($1, $2) ON CONFLICT DO NOTHING")
        .await?;
    match client.execute(&s, &[&me, &id]).await {
        Ok(_) => Ok(no_content()),
        Err(e) if is_fk_violation(&e) => Err(AppError::not_found("post not found")),
        Err(e) => Err(e.into()),
    }
}

/// `DELETE /api/posts/{id}/bookmark`
pub async fn unbookmark(
    State(st): State<AppState>,
    AuthUser(me): AuthUser,
    PathId(id): PathId,
) -> AppResult<Response> {
    let client = st.pool.get().await?;
    let s = client.prepare_cached("DELETE FROM bookmarks WHERE user_id = $1 AND post_id = $2").await?;
    client.execute(&s, &[&me, &id]).await?;
    Ok(no_content())
}

#[cfg(test)]
mod tests {
    use super::parse_hashtags;

    #[test]
    fn hashtags() {
        assert_eq!(parse_hashtags("hi #B #a #b #A_1"), vec!["a", "a_1", "b"]);
        let many: String = (0..15).map(|i| format!("#t{i:02} ")).collect();
        let t = parse_hashtags(&many);
        assert_eq!(t.len(), 10);
        assert_eq!(t[0], "t00");
        assert_eq!(t[9], "t09");
    }
}
