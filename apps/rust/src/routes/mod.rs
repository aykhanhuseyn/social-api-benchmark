//! Router (58 endpoints) and shared route helpers.

mod auth;
mod feed;
mod me;
mod media;
mod messages;
mod notifications;
mod posts;
mod search;
mod stats;
mod system;
mod users;

use std::future::Future;
use std::sync::Arc;

use axum::Router;
use axum::extract::DefaultBodyLimit;
use axum::http::{HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post, put};

use crate::error::{AppError, AppResult};
use crate::models::raw_json;
use crate::state::AppState;

const JSON_LIMIT: usize = 64 * 1024;
/// Whole multipart body; the file part itself is capped at 5 MiB while streaming.
const UPLOAD_LIMIT: usize = 6 * 1024 * 1024;

pub fn router(state: AppState) -> Router {
    let upload_limit = || DefaultBodyLimit::max(UPLOAD_LIMIT);
    Router::new()
        // system
        .route("/health", get(system::health))
        .route("/health/ready", get(system::ready))
        // auth
        .route("/api/auth/register", post(auth::register))
        .route("/api/auth/login", post(auth::login))
        .route("/api/auth/refresh", post(auth::refresh))
        // me
        .route("/api/me", get(me::get_me).patch(me::patch_me))
        .route("/api/me/password", put(me::change_password))
        .route("/api/me/avatar", post(me::upload_avatar).layer(upload_limit()))
        .route("/api/me/bookmarks", get(me::bookmarks))
        .route("/api/me/likes", get(me::likes))
        .route("/api/me/export.pdf", get(me::export_pdf))
        // users (static segments win over {id} in matchit)
        .route("/api/users/suggestions", get(users::suggestions))
        .route("/api/users/by-username/{username}", get(users::by_username))
        .route("/api/users/{id}", get(users::get_user))
        .route("/api/users/{id}/posts", get(users::posts))
        .route("/api/users/{id}/followers", get(users::followers))
        .route("/api/users/{id}/following", get(users::following))
        .route("/api/users/{id}/follow", post(users::follow).delete(users::unfollow))
        .route("/api/users/{id}/relationship", get(users::relationship))
        .route("/api/users/{id}/mutuals", get(users::mutuals))
        .route("/api/users/{id}/stats", get(users::stats))
        .route("/api/users/{id}/avatar", get(users::avatar))
        .route("/api/users/{id}/identicon.png", get(users::identicon))
        .route("/api/users/{id}/activity.png", get(users::activity))
        // posts
        .route("/api/posts", post(posts::create))
        .route("/api/posts/{id}", get(posts::get_post).patch(posts::edit).delete(posts::remove))
        .route("/api/posts/{id}/like", post(posts::like).delete(posts::unlike))
        .route("/api/posts/{id}/likes", get(posts::likers))
        .route("/api/posts/{id}/comments", get(posts::comments).post(posts::add_comment))
        .route("/api/comments/{id}", delete(posts::delete_comment))
        .route("/api/posts/{id}/bookmark", post(posts::bookmark).delete(posts::unbookmark))
        // feeds & trending
        .route("/api/feed", get(feed::home))
        .route("/api/feed/global", get(feed::global))
        .route("/api/trending/posts", get(feed::trending_posts))
        // search & hashtags
        .route("/api/search/posts", get(search::posts))
        .route("/api/search/users", get(search::users))
        .route("/api/hashtags/{tag}/posts", get(search::hashtag_posts))
        .route("/api/trending/hashtags", get(search::trending_hashtags))
        // notifications
        .route("/api/notifications", get(notifications::list))
        .route("/api/notifications/unread-count", get(notifications::unread_count))
        .route("/api/notifications/read-all", post(notifications::read_all))
        // messages
        .route("/api/conversations", get(messages::conversations))
        .route("/api/conversations/{id}/messages", get(messages::thread).post(messages::send))
        .route("/api/conversations/{id}/read", post(messages::mark_read))
        // media
        .route("/api/media", post(media::upload).layer(upload_limit()))
        .route("/api/media/{id}", get(media::get_media))
        .route("/api/media/{id}/raw", get(media::raw))
        .route("/api/media/{id}/thumb", get(media::thumb))
        // stats
        .route("/api/stats", get(stats::stats))
        .route("/api/leaderboard", get(stats::leaderboard))
        .fallback(not_found)
        .method_not_allowed_fallback(not_found)
        .layer(DefaultBodyLimit::max(JSON_LIMIT))
        .with_state(state)
}

async fn not_found() -> AppError {
    AppError::not_found("route not found")
}

fn x_cache(mut res: Response, value: &'static str) -> Response {
    res.headers_mut().insert("x-cache", HeaderValue::from_static(value));
    res
}

/// Cache-aside on the exact JSON body (SPEC §6) with single-flight (`Cache::get_or_compute`).
/// `compute` gets its own `AppState` clone because the recomputation runs as a spawned task.
/// Redis failures fail open (MISS). Errors are never cached. Requests that waited on another
/// request's flight answer `X-Cache: MISS`.
pub(crate) async fn cached<F, Fut>(state: &AppState, key: String, ttl_secs: u64, compute: F) -> Response
where
    F: FnOnce(AppState) -> Fut,
    Fut: Future<Output = AppResult<Vec<u8>>> + Send + 'static,
{
    match state.cache.get_or_compute(key, ttl_secs, compute(state.clone())).await {
        (Ok(body), hit) => x_cache(raw_json(StatusCode::OK, body), if hit { "HIT" } else { "MISS" }),
        (Err(e), _) => x_cache(e.into_response(), "MISS"),
    }
}

/// Runs CPU-heavy image work (decode / resize / encode) on the blocking pool, bounded by the
/// image semaphore. The *owned* permit moves into the blocking closure, so it is released only
/// when the work really ends (also on error or panic), even if the client disconnects and this
/// future is dropped while the blocking task keeps running.
pub(crate) async fn image_job<T, F>(st: &AppState, f: F) -> AppResult<T>
where
    T: Send + 'static,
    F: FnOnce() -> AppResult<T> + Send + 'static,
{
    let permit = Arc::clone(&st.image_permits).acquire_owned().await.map_err(AppError::internal)?;
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        f()
    })
    .await?
}
