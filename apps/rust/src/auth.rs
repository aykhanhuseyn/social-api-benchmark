//! JWT (HS256 only) + bcrypt helpers and the `AuthUser` extractor.

use std::time::{SystemTime, UNIX_EPOCH};

use axum::extract::FromRequestParts;
use axum::http::header::AUTHORIZATION;
use axum::http::request::Parts;
use jsonwebtoken::{Algorithm, DecodingKey, EncodingKey, Header, Validation};
use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult};
use crate::state::AppState;

pub const BCRYPT_COST: u32 = 10;
const TOKEN_TTL_SECS: u64 = 86_400;

pub struct Jwt {
    enc: EncodingKey,
    dec: DecodingKey,
    validation: Validation,
    header: Header,
}

#[derive(Serialize, Deserialize)]
struct Claims {
    sub: String,
    iat: u64,
    exp: u64,
}

#[derive(Deserialize)]
struct VerifyClaims {
    sub: String,
}

impl Jwt {
    pub fn new(secret: &str) -> Result<Self, String> {
        let mut validation = Validation::new(Algorithm::HS256);
        validation.algorithms = vec![Algorithm::HS256];
        validation.leeway = 30;
        validation.validate_exp = true;
        validation.validate_nbf = false;
        validation.validate_aud = false;
        validation.set_required_spec_claims(&["exp", "sub"]);
        Ok(Jwt {
            enc: EncodingKey::from_secret(secret.as_bytes()).map_err(|e| format!("jwt key: {e}"))?,
            dec: DecodingKey::from_secret(secret.as_bytes()).map_err(|e| format!("jwt key: {e}"))?,
            validation,
            header: Header::new(Algorithm::HS256),
        })
    }

    pub fn issue(&self, user_id: i64) -> AppResult<String> {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or_default();
        let claims = Claims { sub: user_id.to_string(), iat: now, exp: now + TOKEN_TTL_SECS };
        jsonwebtoken::encode(&self.header, &claims, &self.enc).map_err(AppError::internal)
    }

    /// Verifies alg (HS256 only), signature (constant time, done by the crate),
    /// exp (30 s leeway) and that `sub` is a positive int64.
    pub fn verify(&self, token: &str) -> Option<i64> {
        let data = jsonwebtoken::decode::<VerifyClaims>(token, &self.dec, &self.validation).ok()?;
        parse_positive_id(&data.claims.sub)
    }
}

pub fn parse_positive_id(s: &str) -> Option<i64> {
    if s.is_empty() || s.len() > 19 || !s.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    s.parse::<i64>().ok().filter(|v| *v > 0)
}

/// Authenticated user id (stateless: no DB lookup).
#[derive(Clone, Copy, Debug)]
pub struct AuthUser(pub i64);

impl FromRequestParts<AppState> for AuthUser {
    type Rejection = AppError;

    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> Result<Self, Self::Rejection> {
        let value = parts
            .headers
            .get(AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .ok_or_else(|| AppError::unauthorized("missing token"))?;
        let token = value
            .strip_prefix("Bearer ")
            .or_else(|| value.strip_prefix("bearer "))
            .map(str::trim)
            .filter(|t| !t.is_empty())
            .ok_or_else(|| AppError::unauthorized("missing token"))?;
        state.jwt.verify(token).map(AuthUser).ok_or_else(|| AppError::unauthorized("invalid token"))
    }
}

/// bcrypt hash on the blocking pool.
pub async fn hash_password(password: String) -> AppResult<String> {
    tokio::task::spawn_blocking(move || bcrypt::hash(password.as_bytes(), BCRYPT_COST))
        .await?
        .map_err(AppError::internal)
}

/// bcrypt verify on the blocking pool. Handles `$2a$`, `$2b$`, `$2y$`.
/// A malformed hash counts as "no match".
pub async fn verify_password(password: String, hash: String) -> AppResult<bool> {
    Ok(tokio::task::spawn_blocking(move || bcrypt::verify(password.as_bytes(), &hash).unwrap_or(false)).await?)
}
