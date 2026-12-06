use std::time::Duration;

use axum::extract::State;
use axum::http::{HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};

use crate::state::AppState;

fn status(code: StatusCode, body: &'static str) -> Response {
    let mut res = (code, body).into_response();
    res.headers_mut()
        .insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json"));
    res
}

/// `GET /health` — no I/O.
pub async fn health() -> Response {
    status(StatusCode::OK, r#"{"status":"ok"}"#)
}

/// `GET /health/ready` — DB `SELECT 1`, Redis `PING`, S3 bucket check.
pub async fn ready(State(st): State<AppState>) -> Response {
    let t = Duration::from_secs(3);
    let db = async {
        let Ok(c) = st.pool.get().await else { return false };
        c.simple_query("SELECT 1").await.is_ok()
    };
    let (db, redis, s3) = tokio::join!(
        tokio::time::timeout(t, db),
        tokio::time::timeout(t, st.cache.ping()),
        tokio::time::timeout(t, st.storage.ready()),
    );
    if matches!((db, redis, s3), (Ok(true), Ok(true), Ok(true))) {
        status(StatusCode::OK, r#"{"status":"ok"}"#)
    } else {
        status(StatusCode::SERVICE_UNAVAILABLE, r#"{"status":"unavailable"}"#)
    }
}
