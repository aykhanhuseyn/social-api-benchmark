use axum::extract::multipart::MultipartRejection;
use axum::extract::{Multipart, State};
use axum::http::{HeaderValue, header};
use axum::response::{IntoResponse, Response};
use serde::Deserialize;

use super::auth::valid_password;
use super::image_job;
use super::posts::{PostList, list_posts};
use crate::auth::{AuthUser, hash_password, verify_password};
use crate::error::{AppError, AppResult};
use crate::extract::{JsonBody, ListQuery, check_text};
use crate::imaging;
use crate::models::{UserFull, format_ts, no_content, ok};
use crate::pdf;
use crate::state::AppState;

async fn load_me(st: &AppState, me: i64) -> AppResult<UserFull> {
    let client = st.pool.get().await?;
    let stmt = client.prepare_cached(concat!("SELECT ", user_cols!(), " FROM users WHERE id = $1")).await?;
    let row = client.query_opt(&stmt, &[&me]).await?.ok_or_else(|| AppError::not_found("user not found"))?;
    UserFull::from_row(&row, true)
}

/// `GET /api/me`
pub async fn get_me(State(st): State<AppState>, AuthUser(me): AuthUser) -> AppResult<Response> {
    ok(&load_me(&st, me).await?)
}

#[derive(Deserialize)]
pub struct PatchMe {
    display_name: Option<String>,
    bio: Option<String>,
}

/// `PATCH /api/me`
pub async fn patch_me(
    State(st): State<AppState>,
    AuthUser(me): AuthUser,
    JsonBody(req): JsonBody<PatchMe>,
) -> AppResult<Response> {
    let display_name = req.display_name.as_deref().map(|d| check_text(d, "display_name", 1, 50)).transpose()?;
    let bio = req.bio.as_deref().map(|b| check_text(b, "bio", 0, 280)).transpose()?;
    let client = st.pool.get().await?;
    let stmt = client
        .prepare_cached(concat!(
            "UPDATE users SET display_name = COALESCE($2, display_name), bio = COALESCE($3, bio) WHERE id = $1 RETURNING ",
            user_cols!()
        ))
        .await?;
    let row = client
        .query_opt(&stmt, &[&me, &display_name, &bio])
        .await?
        .ok_or_else(|| AppError::not_found("user not found"))?;
    drop(client);
    st.cache.del(&format!("cache:user:{me}")).await;
    ok(&UserFull::from_row(&row, true)?)
}

#[derive(Deserialize)]
pub struct ChangePassword {
    current_password: Option<String>,
    new_password: Option<String>,
}

/// `PUT /api/me/password`
pub async fn change_password(
    State(st): State<AppState>,
    AuthUser(me): AuthUser,
    JsonBody(req): JsonBody<ChangePassword>,
) -> AppResult<Response> {
    let (Some(current), Some(new)) = (req.current_password, req.new_password) else {
        return Err(AppError::bad_request("current_password and new_password are required"));
    };
    if !valid_password(&new) {
        return Err(AppError::bad_request("new_password must be 8..72 characters"));
    }
    let hash: String = {
        let client = st.pool.get().await?;
        let stmt = client.prepare_cached("SELECT password_hash FROM users WHERE id = $1").await?;
        let row = client.query_opt(&stmt, &[&me]).await?.ok_or_else(|| AppError::not_found("user not found"))?;
        row.try_get(0)?
    };
    if !verify_password(current, hash).await? {
        return Err(AppError::forbidden("current password is wrong"));
    }
    let new_hash = hash_password(new).await?;
    let client = st.pool.get().await?;
    let stmt = client.prepare_cached("UPDATE users SET password_hash = $2 WHERE id = $1").await?;
    client.execute(&stmt, &[&me, &new_hash]).await?;
    Ok(no_content())
}

/// `POST /api/me/avatar` (multipart `file`)
pub async fn upload_avatar(
    State(st): State<AppState>,
    AuthUser(me): AuthUser,
    mp: Result<Multipart, MultipartRejection>,
) -> AppResult<Response> {
    let mp = mp.map_err(|_| AppError::bad_request("expected multipart/form-data"))?;
    let data = imaging::read_file_part(mp).await?;
    let (kind, _, _) = imaging::validate(&data)?;
    let jpeg = image_job(&st, move || imaging::make_avatar(&data, kind)).await?;
    let key = format!("avatars/{me}.jpg");
    st.storage.put(&key, &jpeg, "image/jpeg").await.map_err(AppError::internal)?;
    let client = st.pool.get().await?;
    let stmt = client
        .prepare_cached(concat!("UPDATE users SET avatar_key = $2 WHERE id = $1 RETURNING ", user_cols!()))
        .await?;
    let row = client.query_opt(&stmt, &[&me, &key]).await?.ok_or_else(|| AppError::not_found("user not found"))?;
    drop(client);
    st.cache.del(&format!("cache:user:{me}")).await;
    ok(&UserFull::from_row(&row, true)?)
}

/// `GET /api/me/bookmarks`
pub async fn bookmarks(State(st): State<AppState>, AuthUser(me): AuthUser, q: ListQuery) -> AppResult<Response> {
    list_posts(&st, PostList::Bookmarks, me, &q).await
}

/// `GET /api/me/likes`
pub async fn likes(State(st): State<AppState>, AuthUser(me): AuthUser, q: ListQuery) -> AppResult<Response> {
    list_posts(&st, PostList::Likes, me, &q).await
}

/// `GET /api/me/export.pdf`
pub async fn export_pdf(State(st): State<AppState>, AuthUser(me): AuthUser) -> AppResult<Response> {
    let client = st.pool.get().await?;
    let s_user = client.prepare_cached(concat!("SELECT ", user_cols!(), " FROM users WHERE id = $1")).await?;
    let s_posts = client
        .prepare_cached(
            "SELECT created_at, like_count, comment_count, body FROM posts WHERE user_id = $1 ORDER BY id DESC LIMIT 100",
        )
        .await?;
    let params: [&(dyn tokio_postgres::types::ToSql + Sync); 1] = [&me];
    let (user, posts) = tokio::try_join!(client.query_opt(&s_user, &params), client.query(&s_posts, &params))?;
    drop(client);
    let user = UserFull::from_row(&user.ok_or_else(|| AppError::not_found("user not found"))?, true)?;
    let recent = posts
        .iter()
        .map(|r| {
            Ok(pdf::ExportPost {
                created_at: r.try_get(0)?,
                like_count: r.try_get(1)?,
                comment_count: r.try_get(2)?,
                body: r.try_get(3)?,
            })
        })
        .collect::<AppResult<Vec<_>>>()?;
    let generated = String::from_utf8_lossy(&format_ts(&time::OffsetDateTime::now_utc())).into_owned();
    // Usernames are ^[A-Za-z0-9_]{3,30}$ on register; filter anyway so a bad DB row can never
    // inject quotes / CRLF into the header (or turn into a 500).
    let safe: String = user.username.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '_').collect();
    let filename = format!("attachment; filename=\"export-{safe}.pdf\"");
    let data = pdf::ExportData {
        username: user.username,
        display_name: user.display_name,
        bio: user.bio,
        followers: user.follower_count,
        following: user.following_count,
        posts: user.post_count,
        generated,
        recent,
    };
    let bytes = tokio::task::spawn_blocking(move || pdf::render(&data)).await?;
    let mut res = bytes.into_response();
    let h = res.headers_mut();
    h.insert(header::CONTENT_TYPE, HeaderValue::from_static("application/pdf"));
    h.insert(header::CONTENT_DISPOSITION, HeaderValue::from_str(&filename).map_err(AppError::internal)?);
    Ok(res)
}
