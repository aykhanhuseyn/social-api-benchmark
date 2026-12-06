use axum::extract::multipart::MultipartRejection;
use axum::extract::{Multipart, State};
use axum::http::{HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};

use super::image_job;
use crate::auth::AuthUser;
use crate::error::{AppError, AppResult};
use crate::extract::PathId;
use crate::imaging;
use crate::models::{Media, MediaUrl, Ts, json, ok};
use crate::state::AppState;

/// `POST /api/media` (multipart `file`)
pub async fn upload(
    State(st): State<AppState>,
    AuthUser(me): AuthUser,
    mp: Result<Multipart, MultipartRejection>,
) -> AppResult<Response> {
    let mp = mp.map_err(|_| AppError::bad_request("expected multipart/form-data"))?;
    let data = imaging::read_file_part(mp).await?;
    let (kind, width, height) = imaging::validate(&data)?;
    let (data, thumb) = image_job(&st, move || imaging::make_thumbnail(&data, kind).map(|t| (data, t))).await?;
    let id = uuid::Uuid::new_v4();
    let object_key = format!("media/{me}/{id}.{}", kind.ext());
    let thumb_key = format!("media/{me}/{id}_thumb.jpg");
    tokio::try_join!(
        st.storage.put(&object_key, &data, kind.content_type()),
        st.storage.put(&thumb_key, &thumb, "image/jpeg"),
    )
    .map_err(AppError::internal)?;

    // Bounded by validation: size <= 5 MiB, dimensions <= 4096.
    let size = i32::try_from(data.len()).map_err(AppError::internal)?;
    let (w, h) = (i32::try_from(width).map_err(AppError::internal)?, i32::try_from(height).map_err(AppError::internal)?);
    let client = st.pool.get().await?;
    let s = client
        .prepare_cached(
            "INSERT INTO media (user_id, object_key, thumb_key, content_type, size_bytes, width, height) \
             VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id, created_at",
        )
        .await?;
    let row = client.query_one(&s, &[&me, &object_key, &thumb_key, &kind.content_type(), &size, &w, &h]).await?;
    let id: i64 = row.try_get(0)?;
    json(
        StatusCode::CREATED,
        &Media {
            id,
            url: MediaUrl(id, "raw"),
            thumb_url: MediaUrl(id, "thumb"),
            width: w,
            height: h,
            content_type: kind.content_type().to_string(),
            size,
            created_at: Ts(row.try_get(1)?),
        },
    )
}

/// `GET /api/media/{id}`
pub async fn get_media(State(st): State<AppState>, AuthUser(_me): AuthUser, PathId(id): PathId) -> AppResult<Response> {
    let client = st.pool.get().await?;
    let s = client
        .prepare_cached(
            "SELECT id, user_id, object_key, thumb_key, content_type, size_bytes, width, height, created_at \
             FROM media WHERE id = $1",
        )
        .await?;
    let r = client.query_opt(&s, &[&id]).await?.ok_or_else(|| AppError::not_found("media not found"))?;
    ok(&Media {
        id,
        url: MediaUrl(id, "raw"),
        thumb_url: MediaUrl(id, "thumb"),
        content_type: r.try_get(4)?,
        size: r.try_get(5)?,
        width: r.try_get(6)?,
        height: r.try_get(7)?,
        created_at: Ts(r.try_get(8)?),
    })
}

async fn serve_object(st: &AppState, id: i64, thumb: bool) -> AppResult<Response> {
    let (key, content_type): (String, String) = {
        let client = st.pool.get().await?;
        let s = client.prepare_cached("SELECT object_key, thumb_key, content_type FROM media WHERE id = $1").await?;
        let r = client.query_opt(&s, &[&id]).await?.ok_or_else(|| AppError::not_found("media not found"))?;
        if thumb { (r.try_get(1)?, "image/jpeg".to_string()) } else { (r.try_get(0)?, r.try_get(2)?) }
    };
    let bytes =
        st.storage.get(&key).await.map_err(AppError::internal)?.ok_or_else(|| AppError::not_found("media not found"))?;
    let ct = HeaderValue::from_str(&content_type).map_err(AppError::internal)?;
    Ok(([(header::CONTENT_TYPE, ct)], bytes).into_response())
}

/// `GET /api/media/{id}/raw` [public]
pub async fn raw(State(st): State<AppState>, PathId(id): PathId) -> AppResult<Response> {
    serve_object(&st, id, false).await
}

/// `GET /api/media/{id}/thumb` [public]
pub async fn thumb(State(st): State<AppState>, PathId(id): PathId) -> AppResult<Response> {
    serve_object(&st, id, true).await
}
