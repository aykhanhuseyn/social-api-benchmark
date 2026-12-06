//! Request extractors that map every rejection to the SPEC error body.

use std::time::Duration;

use axum::body::Bytes;
use axum::extract::{FromRequest, FromRequestParts, Path, RawQuery, Request};
use axum::http::StatusCode;
use axum::http::request::Parts;
use serde::de::DeserializeOwned;

use crate::auth::parse_positive_id;
use crate::error::AppError;

/// Max time to receive a request body (slow-body guard; headers have their own timeout in main.rs).
pub const BODY_READ_TIMEOUT: Duration = Duration::from_secs(30);

/// JSON body: size limit (DefaultBodyLimit, 64 KiB, also enforced for chunked bodies) -> 413,
/// any parse error -> 400. The Content-Type header is not required (simplest behavior).
/// Invalid UTF-8 and lone surrogates are rejected by serde_json (400).
pub struct JsonBody<T>(pub T);

impl<S: Send + Sync, T: DeserializeOwned> FromRequest<S> for JsonBody<T> {
    type Rejection = AppError;

    async fn from_request(req: Request, state: &S) -> Result<Self, Self::Rejection> {
        let bytes = tokio::time::timeout(BODY_READ_TIMEOUT, Bytes::from_request(req, state))
            .await
            .map_err(|_| AppError::bad_request("body read timeout"))?
            .map_err(|e| {
                if e.status() == StatusCode::PAYLOAD_TOO_LARGE {
                    AppError::too_large("body too large")
                } else {
                    AppError::bad_request("cannot read body")
                }
            })?;
        serde_json::from_slice(&bytes).map(JsonBody).map_err(|_| AppError::bad_request("invalid JSON body"))
    }
}

/// Single positive int64 path parameter.
pub struct PathId(pub i64);

impl<S: Send + Sync> FromRequestParts<S> for PathId {
    type Rejection = AppError;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, Self::Rejection> {
        let Path(raw) = Path::<String>::from_request_parts(parts, state)
            .await
            .map_err(|_| AppError::bad_request("invalid path parameter"))?;
        parse_positive_id(&raw).map(PathId).ok_or_else(|| AppError::bad_request("id must be a positive integer"))
    }
}

/// Single string path parameter (percent-decoded; invalid UTF-8 or NUL -> 400).
pub struct PathStr(pub String);

impl<S: Send + Sync> FromRequestParts<S> for PathStr {
    type Rejection = AppError;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, Self::Rejection> {
        let Path(raw) = Path::<String>::from_request_parts(parts, state)
            .await
            .map_err(|_| AppError::bad_request("invalid path parameter"))?;
        if has_nul(&raw) {
            return Err(AppError::bad_request("invalid path parameter"));
        }
        Ok(PathStr(raw))
    }
}

/// Query string: `limit`, `before` (validated, SPEC §2.2) and raw `q` (NUL -> 400; invalid
/// UTF-8 is decoded leniently to U+FFFD by `form_urlencoded`, which SPEC §2 allows).
pub struct ListQuery {
    pub limit: i64,
    pub before: Option<i64>,
    pub q: Option<String>,
}

impl<S: Send + Sync> FromRequestParts<S> for ListQuery {
    type Rejection = AppError;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, Self::Rejection> {
        let RawQuery(raw) = RawQuery::from_request_parts(parts, state)
            .await
            .map_err(|_| AppError::bad_request("invalid query"))?;
        let mut limit = None;
        let mut before = None;
        let mut q = None;
        if let Some(raw) = raw {
            for (k, v) in form_urlencoded::parse(raw.as_bytes()) {
                match &*k {
                    "limit" if limit.is_none() => limit = Some(v.into_owned()),
                    "before" if before.is_none() => before = Some(v.into_owned()),
                    "q" if q.is_none() => q = Some(v.into_owned()),
                    _ => {}
                }
            }
        }
        let limit = match limit {
            None => 20,
            Some(s) => match parse_positive_id(&s) {
                Some(n) if n <= 100 => n,
                _ => return Err(AppError::bad_request("limit must be 1..100")),
            },
        };
        let before = match before {
            None => None,
            Some(s) => {
                Some(parse_positive_id(&s).ok_or_else(|| AppError::bad_request("before must be a positive integer"))?)
            }
        };
        if q.as_deref().is_some_and(has_nul) {
            return Err(AppError::bad_request("q must not contain NUL"));
        }
        Ok(ListQuery { limit, before, q })
    }
}

// ------------------------------------------------------------------ validation helpers

/// Trim, then check the length in Unicode code points.
pub fn trimmed_text(value: Option<String>, field: &str, min: usize, max: usize) -> Result<String, AppError> {
    let v = value.ok_or_else(|| AppError::bad_request(format!("{field} is required")))?;
    check_text(&v, field, min, max)
}

/// SPEC §2: text containing NUL (U+0000) -> 400 (PostgreSQL rejects it in `text`).
pub fn has_nul(s: &str) -> bool {
    s.as_bytes().contains(&0)
}

pub fn check_text(v: &str, field: &str, min: usize, max: usize) -> Result<String, AppError> {
    if has_nul(v) {
        return Err(AppError::bad_request(format!("{field} must not contain NUL")));
    }
    let t = v.trim();
    let n = t.chars().count();
    if n < min || n > max {
        return Err(AppError::bad_request(format!("{field} must be {min}..{max} characters")));
    }
    Ok(t.to_string())
}

/// `^[A-Za-z0-9_]{min,max}$`
pub fn is_word(s: &str, min: usize, max: usize) -> bool {
    let n = s.len();
    n >= min && n <= max && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn text_rules() {
        assert_eq!(check_text("  hi  ", "body", 1, 5).unwrap(), "hi");
        assert_eq!(check_text("a\0b", "body", 1, 5).unwrap_err().code, "bad_request");
        assert_eq!(check_text("   ", "body", 1, 5).unwrap_err().code, "bad_request");
        assert!(check_text("😀😀😀", "body", 1, 3).is_ok());
        assert!(is_word("user_1", 3, 30));
        assert!(!is_word("us", 3, 30));
        assert!(!is_word("bad-name", 3, 30));
    }
}
