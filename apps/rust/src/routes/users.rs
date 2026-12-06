use axum::extract::State;
use axum::http::{HeaderValue, header};
use axum::response::{IntoResponse, Response};
use serde::Serialize;

use super::cached;
use super::posts::{PostList, list_posts};
use crate::auth::AuthUser;
use crate::error::{AppError, AppResult, is_fk_violation};
use crate::extract::{ListQuery, PathId, PathStr, is_word};
use crate::imaging;
use crate::models::{Items, Paged, UserFull, UserSummary, json_bytes, no_content, ok};
use crate::state::AppState;

fn summaries(rows: &[tokio_postgres::Row]) -> AppResult<Vec<UserSummary>> {
    rows.iter().map(|r| UserSummary::from_row(r, 0)).collect()
}

/// `GET /api/users/{id}` [cached]
pub async fn get_user(State(st): State<AppState>, AuthUser(_me): AuthUser, PathId(id): PathId) -> Response {
    cached(&st, format!("cache:user:{id}"), 60, move |st| async move {
        let client = st.pool.get().await?;
        let s = client.prepare_cached(concat!("SELECT ", user_cols!(), " FROM users WHERE id = $1")).await?;
        let row = client.query_opt(&s, &[&id]).await?.ok_or_else(|| AppError::not_found("user not found"))?;
        json_bytes(&UserFull::from_row(&row, false)?)
    })
    .await
}

/// `GET /api/users/by-username/{username}` (case-insensitive)
pub async fn by_username(
    State(st): State<AppState>,
    AuthUser(_me): AuthUser,
    PathStr(username): PathStr,
) -> AppResult<Response> {
    if !is_word(&username, 1, 30) {
        return Err(AppError::not_found("user not found"));
    }
    let client = st.pool.get().await?;
    let s = client
        .prepare_cached(concat!("SELECT ", user_cols!(), " FROM users WHERE lower(username) = lower($1)"))
        .await?;
    let row = client.query_opt(&s, &[&username]).await?.ok_or_else(|| AppError::not_found("user not found"))?;
    ok(&UserFull::from_row(&row, false)?)
}

/// `GET /api/users/{id}/posts`
pub async fn posts(
    State(st): State<AppState>,
    AuthUser(me): AuthUser,
    PathId(id): PathId,
    q: ListQuery,
) -> AppResult<Response> {
    list_posts(&st, PostList::User(id), me, &q).await
}

/// `GET /api/users/{id}/followers` — cursor = user id.
pub async fn followers(
    State(st): State<AppState>,
    AuthUser(_me): AuthUser,
    PathId(id): PathId,
    q: ListQuery,
) -> AppResult<Response> {
    let client = st.pool.get().await?;
    let s = client
        .prepare_cached(
            "SELECT u.id, u.username, u.display_name, u.avatar_key \
             FROM follows f JOIN users u ON u.id = f.follower_id \
             WHERE f.followee_id = $1 AND ($2::bigint IS NULL OR f.follower_id < $2) \
             ORDER BY f.follower_id DESC LIMIT $3",
        )
        .await?;
    let rows = client.query(&s, &[&id, &q.before, &q.limit]).await?;
    drop(client);
    ok(&Paged::new(summaries(&rows)?, q.limit, |u| u.id))
}

/// `GET /api/users/{id}/following` — cursor = user id.
pub async fn following(
    State(st): State<AppState>,
    AuthUser(_me): AuthUser,
    PathId(id): PathId,
    q: ListQuery,
) -> AppResult<Response> {
    let client = st.pool.get().await?;
    let s = client
        .prepare_cached(
            "SELECT u.id, u.username, u.display_name, u.avatar_key \
             FROM follows f JOIN users u ON u.id = f.followee_id \
             WHERE f.follower_id = $1 AND ($2::bigint IS NULL OR f.followee_id < $2) \
             ORDER BY f.followee_id DESC LIMIT $3",
        )
        .await?;
    let rows = client.query(&s, &[&id, &q.before, &q.limit]).await?;
    drop(client);
    ok(&Paged::new(summaries(&rows)?, q.limit, |u| u.id))
}

/// `POST /api/users/{id}/follow`
pub async fn follow(State(st): State<AppState>, AuthUser(me): AuthUser, PathId(id): PathId) -> AppResult<Response> {
    if id == me {
        return Err(AppError::bad_request("cannot follow yourself"));
    }
    let mut client = st.pool.get().await?;
    let tx = client.transaction().await?;
    let s = tx
        .prepare_cached(
            "INSERT INTO follows (follower_id, followee_id) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING followee_id",
        )
        .await?;
    match tx.query_opt(&s, &[&me, &id]).await {
        Ok(Some(_)) => {
            let n = tx
                .prepare_cached("INSERT INTO notifications (user_id, actor_id, type) VALUES ($1, $2, 'follow')")
                .await?;
            tx.execute(&n, &[&id, &me]).await?;
        }
        Ok(None) => {}
        Err(e) if is_fk_violation(&e) => return Err(AppError::not_found("user not found")),
        Err(e) => return Err(e.into()),
    }
    tx.commit().await?;
    Ok(no_content())
}

/// `DELETE /api/users/{id}/follow`
pub async fn unfollow(State(st): State<AppState>, AuthUser(me): AuthUser, PathId(id): PathId) -> AppResult<Response> {
    let client = st.pool.get().await?;
    let s = client.prepare_cached("DELETE FROM follows WHERE follower_id = $1 AND followee_id = $2").await?;
    client.execute(&s, &[&me, &id]).await?;
    Ok(no_content())
}

#[derive(Serialize)]
struct Relationship {
    following: bool,
    followed_by: bool,
}

/// `GET /api/users/{id}/relationship`
pub async fn relationship(
    State(st): State<AppState>,
    AuthUser(me): AuthUser,
    PathId(id): PathId,
) -> AppResult<Response> {
    let client = st.pool.get().await?;
    let s = client
        .prepare_cached(
            "SELECT EXISTS(SELECT 1 FROM follows WHERE follower_id = $1 AND followee_id = $2), \
                    EXISTS(SELECT 1 FROM follows WHERE follower_id = $2 AND followee_id = $1)",
        )
        .await?;
    let row = client.query_one(&s, &[&me, &id]).await?;
    ok(&Relationship { following: row.try_get(0)?, followed_by: row.try_get(1)? })
}

/// `GET /api/users/{id}/mutuals` — users I follow who also follow {id}, max 20.
pub async fn mutuals(State(st): State<AppState>, AuthUser(me): AuthUser, PathId(id): PathId) -> AppResult<Response> {
    let client = st.pool.get().await?;
    let s = client
        .prepare_cached(
            "SELECT u.id, u.username, u.display_name, u.avatar_key \
             FROM follows a \
             JOIN follows b ON b.follower_id = a.followee_id AND b.followee_id = $2 \
             JOIN users u ON u.id = a.followee_id \
             WHERE a.follower_id = $1 ORDER BY u.id LIMIT 20",
        )
        .await?;
    let rows = client.query(&s, &[&me, &id]).await?;
    drop(client);
    ok(&Items { items: summaries(&rows)? })
}

#[derive(Serialize)]
struct Suggestion {
    user: UserSummary,
    mutual_count: i64,
}

/// `GET /api/users/suggestions` — friends of friends, max 10.
pub async fn suggestions(State(st): State<AppState>, AuthUser(me): AuthUser) -> AppResult<Response> {
    let client = st.pool.get().await?;
    let s = client
        .prepare_cached(
            "SELECT u.id, u.username, u.display_name, u.avatar_key, count(*) AS mutual_count \
             FROM follows f1 \
             JOIN follows f2 ON f2.follower_id = f1.followee_id \
             JOIN users u ON u.id = f2.followee_id \
             WHERE f1.follower_id = $1 AND f2.followee_id <> $1 \
               AND NOT EXISTS (SELECT 1 FROM follows f3 WHERE f3.follower_id = $1 AND f3.followee_id = f2.followee_id) \
             GROUP BY u.id ORDER BY mutual_count DESC, u.id ASC LIMIT 10",
        )
        .await?;
    let rows = client.query(&s, &[&me]).await?;
    drop(client);
    let items = rows
        .iter()
        .map(|r| Ok(Suggestion { user: UserSummary::from_row(r, 0)?, mutual_count: r.try_get(4)? }))
        .collect::<AppResult<Vec<_>>>()?;
    ok(&Items { items })
}

#[derive(Serialize)]
struct TagCount {
    tag: String,
    count: i64,
}

#[derive(Serialize)]
struct UserStats {
    user_id: i64,
    posts: i32,
    followers: i32,
    following: i32,
    likes_received: i64,
    comments_received: i64,
    top_hashtags: Vec<TagCount>,
}

/// `GET /api/users/{id}/stats` [cached]
pub async fn stats(State(st): State<AppState>, AuthUser(_me): AuthUser, PathId(id): PathId) -> Response {
    cached(&st, format!("cache:user_stats:{id}"), 60, move |st| async move {
        let client = st.pool.get().await?;
        let s1 = client
            .prepare_cached(
                "SELECT u.post_count, u.follower_count, u.following_count, \
                 COALESCE((SELECT sum(like_count) FROM posts WHERE user_id = u.id), 0)::bigint AS likes_received, \
                 COALESCE((SELECT sum(comment_count) FROM posts WHERE user_id = u.id), 0)::bigint AS comments_received \
                 FROM users u WHERE u.id = $1",
            )
            .await?;
        let s2 = client
            .prepare_cached(
                "SELECT h.tag, count(*) AS c FROM post_hashtags ph \
                 JOIN posts p ON p.id = ph.post_id JOIN hashtags h ON h.id = ph.hashtag_id \
                 WHERE p.user_id = $1 GROUP BY h.tag ORDER BY c DESC, h.tag ASC LIMIT 5",
            )
            .await?;
        // Pipelined on one connection.
        let params: [&(dyn tokio_postgres::types::ToSql + Sync); 1] = [&id];
        let (row, tags) = tokio::try_join!(client.query_opt(&s1, &params), client.query(&s2, &params))?;
        drop(client);
        let row = row.ok_or_else(|| AppError::not_found("user not found"))?;
        let top_hashtags = tags
            .iter()
            .map(|r| Ok(TagCount { tag: r.try_get(0)?, count: r.try_get(1)? }))
            .collect::<AppResult<Vec<_>>>()?;
        json_bytes(&UserStats {
            user_id: id,
            posts: row.try_get(0)?,
            followers: row.try_get(1)?,
            following: row.try_get(2)?,
            likes_received: row.try_get(3)?,
            comments_received: row.try_get(4)?,
            top_hashtags,
        })
    })
    .await
}

/// `GET /api/users/{id}/avatar` [public]
pub async fn avatar(State(st): State<AppState>, PathId(id): PathId) -> AppResult<Response> {
    let key: Option<String> = {
        let client = st.pool.get().await?;
        let s = client.prepare_cached("SELECT avatar_key FROM users WHERE id = $1").await?;
        match client.query_opt(&s, &[&id]).await? {
            Some(r) => r.try_get(0)?,
            None => None,
        }
    };
    let key = key.ok_or_else(|| AppError::not_found("avatar not found"))?;
    let bytes = st
        .storage
        .get(&key)
        .await
        .map_err(AppError::internal)?
        .ok_or_else(|| AppError::not_found("avatar not found"))?;
    Ok(([(header::CONTENT_TYPE, HeaderValue::from_static("image/jpeg"))], bytes).into_response())
}

fn png(bytes: Vec<u8>, cache_control: &'static str) -> Response {
    (
        [
            (header::CONTENT_TYPE, HeaderValue::from_static("image/png")),
            (header::CACHE_CONTROL, HeaderValue::from_static(cache_control)),
        ],
        bytes,
    )
        .into_response()
}

/// `GET /api/users/{id}/identicon.png` [public]
pub async fn identicon(State(st): State<AppState>, PathId(id): PathId) -> AppResult<Response> {
    let username: String = {
        let client = st.pool.get().await?;
        let s = client.prepare_cached("SELECT username FROM users WHERE id = $1").await?;
        client.query_opt(&s, &[&id]).await?.ok_or_else(|| AppError::not_found("user not found"))?.try_get(0)?
    };
    // ~80 µs of CPU for a 250x250 PNG: cheaper inline than a blocking-pool hop.
    Ok(png(imaging::identicon(&username)?, "public, max-age=86400"))
}

/// `GET /api/users/{id}/activity.png`
pub async fn activity(State(st): State<AppState>, AuthUser(_me): AuthUser, PathId(id): PathId) -> AppResult<Response> {
    let client = st.pool.get().await?;
    let s_user = client.prepare_cached("SELECT 1 FROM users WHERE id = $1").await?;
    let s_act = client
        .prepare_cached(
            "SELECT ((now() AT TIME ZONE 'UTC')::date - (created_at AT TIME ZONE 'UTC')::date) AS days_ago, count(*) AS n \
             FROM posts \
             WHERE user_id = $1 AND created_at >= (((now() AT TIME ZONE 'UTC')::date - 29)::timestamp AT TIME ZONE 'UTC') \
             GROUP BY 1",
        )
        .await?;
    let params: [&(dyn tokio_postgres::types::ToSql + Sync); 1] = [&id];
    let (user, rows) = tokio::try_join!(client.query_opt(&s_user, &params), client.query(&s_act, &params))?;
    drop(client);
    if user.is_none() {
        return Err(AppError::not_found("user not found"));
    }
    let mut counts = [0i64; 30];
    for r in &rows {
        let days_ago: i32 = r.try_get(0)?;
        let n: i64 = r.try_get(1)?;
        if (0..30).contains(&days_ago) {
            counts[(29 - days_ago) as usize] = n;
        }
    }
    Ok(png(imaging::activity_chart(&counts)?, "private, max-age=60"))
}
