use std::sync::LazyLock;

use axum::extract::State;
use axum::http::StatusCode;
use axum::response::Response;
use regex::Regex;
use serde::{Deserialize, Serialize};

use crate::auth::{AuthUser, hash_password, verify_password};
use crate::error::{AppError, AppResult, is_unique_violation};
use crate::extract::{JsonBody, check_text, has_nul, is_word};
use crate::models::{UserFull, json, ok};
use crate::state::AppState;

static EMAIL_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^[^@\s]+@[^@\s]+\.[^@\s]+$").expect("valid regex")
});

#[derive(Deserialize)]
pub struct RegisterReq {
    username: Option<String>,
    email: Option<String>,
    password: Option<String>,
    display_name: Option<String>,
}

/// Fields are raw JSON values: a wrong type is a failed login (401), not a 400 (SPEC §4).
#[derive(Deserialize)]
pub struct LoginReq {
    username: Option<serde_json::Value>,
    password: Option<serde_json::Value>,
}

#[derive(Serialize)]
struct AuthResp {
    token: String,
    user: UserFull,
}

#[derive(Serialize)]
struct TokenResp {
    token: String,
}

/// 8..72 code points, no NUL (SPEC §2: NUL in any text input -> 400).
pub fn valid_password(p: &str) -> bool {
    !has_nul(p) && (8..=72).contains(&p.chars().count())
}

/// `POST /api/auth/register`
pub async fn register(State(st): State<AppState>, JsonBody(req): JsonBody<RegisterReq>) -> AppResult<Response> {
    let username = req.username.unwrap_or_default();
    if !is_word(&username, 3, 30) {
        return Err(AppError::bad_request("username must match ^[A-Za-z0-9_]{3,30}$"));
    }
    let email = req.email.unwrap_or_default();
    // `\s` does not match NUL, so check it explicitly (PostgreSQL rejects NUL -> would be a 500).
    if email.chars().count() > 254 || has_nul(&email) || !EMAIL_RE.is_match(&email) {
        return Err(AppError::bad_request("invalid email"));
    }
    let email = email.to_lowercase();
    let password = req.password.unwrap_or_default();
    if !valid_password(&password) {
        return Err(AppError::bad_request("password must be 8..72 characters"));
    }
    let display_name = match req.display_name {
        None => username.clone(),
        Some(d) => check_text(&d, "display_name", 1, 50)?,
    };
    let hash = hash_password(password).await?;

    let client = st.pool.get().await?;
    let stmt = client
        .prepare_cached(concat!(
            "INSERT INTO users (username, email, password_hash, display_name) VALUES ($1, $2, $3, $4) RETURNING ",
            user_cols!()
        ))
        .await?;
    let row = match client.query_one(&stmt, &[&username, &email, &hash, &display_name]).await {
        Ok(r) => r,
        Err(e) if is_unique_violation(&e) => return Err(AppError::conflict("username or email already taken")),
        Err(e) => return Err(e.into()),
    };
    let user = UserFull::from_row(&row, true)?;
    let token = st.jwt.issue(user.id)?;
    json(StatusCode::CREATED, &AuthResp { token, user })
}

/// `POST /api/auth/login`
pub async fn login(State(st): State<AppState>, JsonBody(req): JsonBody<LoginReq>) -> AppResult<Response> {
    // SPEC §4: invalid username / password shape -> 401 at once, no Redis or DB call.
    let username = req.username.as_ref().and_then(|v| v.as_str()).filter(|u| is_word(u, 3, 30));
    let password = req
        .password
        .as_ref()
        .and_then(|v| v.as_str())
        .filter(|p| (1..=72).contains(&p.chars().count()));
    let (Some(username), Some(password)) = (username, password) else {
        return Err(AppError::unauthorized("invalid credentials"));
    };
    let password = password.to_string();
    // Username is ASCII here, so to_ascii_lowercase == Postgres lower().
    let lower = username.to_ascii_lowercase();
    // Rate limit first. Redis failure -> None -> fail open.
    if let Some(n) = st.cache.incr_with_ttl(&format!("rl:login:{lower}"), 60).await
        && n > 10
    {
        return Err(AppError::rate_limited());
    }

    let client = st.pool.get().await?;
    let stmt = client
        .prepare_cached(concat!(
            "SELECT ",
            user_cols!(),
            ", password_hash FROM users WHERE lower(username) = lower($1)"
        ))
        .await?;
    let row = client.query_opt(&stmt, &[&username]).await?;
    drop(client);
    let Some(row) = row else {
        let _ = verify_password(password, st.dummy_hash.clone()).await?;
        return Err(AppError::unauthorized("invalid credentials"));
    };
    let hash: String = row.try_get(10)?;
    if !verify_password(password, hash).await? {
        return Err(AppError::unauthorized("invalid credentials"));
    }
    let user = UserFull::from_row(&row, true)?;
    let token = st.jwt.issue(user.id)?;
    ok(&AuthResp { token, user })
}

/// `POST /api/auth/refresh`
pub async fn refresh(State(st): State<AppState>, AuthUser(me): AuthUser) -> AppResult<Response> {
    ok(&TokenResp { token: st.jwt.issue(me)? })
}
