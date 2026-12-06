//! JSON response objects (SPEC §3) and row mappers.
//!
//! Row mappers use column indexes and `try_get` (no panics on type mismatch).

use axum::http::{HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use time::OffsetDateTime;
use serde::{Serialize, Serializer};
use tokio_postgres::Row;

use crate::error::{AppError, AppResult};

// ------------------------------------------------------------------ timestamps

/// UTC timestamp serialized as `YYYY-MM-DDTHH:MM:SS.mmmZ` (microseconds truncated).
#[derive(Clone, Copy, Debug)]
pub struct Ts(pub OffsetDateTime);

pub fn format_ts(dt: &OffsetDateTime) -> [u8; 24] {
    fn put(buf: &mut [u8], mut v: u32, width: usize) {
        for i in (0..width).rev() {
            buf[i] = b'0' + (v % 10) as u8;
            v /= 10;
        }
    }
    let dt = dt.to_offset(time::UtcOffset::UTC);
    let mut b = *b"0000-00-00T00:00:00.000Z";
    put(&mut b[0..4], dt.year().clamp(0, 9999).unsigned_abs(), 4);
    put(&mut b[5..7], u32::from(u8::from(dt.month())), 2);
    put(&mut b[8..10], u32::from(dt.day()), 2);
    put(&mut b[11..13], u32::from(dt.hour()), 2);
    put(&mut b[14..16], u32::from(dt.minute()), 2);
    put(&mut b[17..19], u32::from(dt.second()), 2);
    put(&mut b[20..23], u32::from(dt.millisecond()), 3);
    b
}

impl Serialize for Ts {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        let b = format_ts(&self.0);
        // The buffer is pure ASCII.
        s.serialize_str(std::str::from_utf8(&b).unwrap_or("1970-01-01T00:00:00.000Z"))
    }
}

/// `"/api/users/{id}/avatar"`
#[derive(Clone, Copy, Debug)]
pub struct AvatarUrl(pub i64);
impl Serialize for AvatarUrl {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.collect_str(&format_args!("/api/users/{}/avatar", self.0))
    }
}

/// `"/api/media/{id}/raw"` or `"/api/media/{id}/thumb"`
#[derive(Clone, Copy, Debug)]
pub struct MediaUrl(pub i64, pub &'static str);
impl Serialize for MediaUrl {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.collect_str(&format_args!("/api/media/{}/{}", self.0, self.1))
    }
}

// ------------------------------------------------------------------ responses

pub fn json_bytes<T: Serialize>(v: &T) -> AppResult<Vec<u8>> {
    serde_json::to_vec(v).map_err(AppError::internal)
}

pub fn raw_json(status: StatusCode, body: impl IntoResponse) -> Response {
    let mut res = (status, body).into_response();
    res.headers_mut()
        .insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json"));
    res
}

pub fn json<T: Serialize>(status: StatusCode, v: &T) -> AppResult<Response> {
    Ok(raw_json(status, json_bytes(v)?))
}

pub fn ok<T: Serialize>(v: &T) -> AppResult<Response> {
    json(StatusCode::OK, v)
}

pub fn no_content() -> Response {
    StatusCode::NO_CONTENT.into_response()
}

#[derive(Serialize)]
pub struct Items<T> {
    pub items: Vec<T>,
}

#[derive(Serialize)]
pub struct Paged<T> {
    pub items: Vec<T>,
    pub next_cursor: Option<i64>,
}

impl<T> Paged<T> {
    pub fn new(items: Vec<T>, limit: i64, cursor: impl Fn(&T) -> i64) -> Self {
        let next_cursor = if items.len() as i64 == limit { items.last().map(cursor) } else { None };
        Paged { items, next_cursor }
    }
}

// ------------------------------------------------------------------ users

#[derive(Serialize, Debug)]
pub struct UserSummary {
    pub id: i64,
    pub username: String,
    pub display_name: String,
    pub avatar_url: Option<AvatarUrl>,
}

impl UserSummary {
    /// Columns at `off`: id, username, display_name, avatar_key
    pub fn from_row(row: &Row, off: usize) -> AppResult<Self> {
        let id: i64 = row.try_get(off)?;
        let avatar_key: Option<&str> = row.try_get(off + 3)?;
        Ok(UserSummary {
            id,
            username: row.try_get(off + 1)?,
            display_name: row.try_get(off + 2)?,
            avatar_url: avatar_key.map(|_| AvatarUrl(id)),
        })
    }
}

/// `UserPublic` (email = None) or `Me` (email = Some).
#[derive(Serialize, Debug)]
pub struct UserFull {
    pub id: i64,
    pub username: String,
    pub display_name: String,
    pub avatar_url: Option<AvatarUrl>,
    pub bio: String,
    pub follower_count: i32,
    pub following_count: i32,
    pub post_count: i32,
    pub created_at: Ts,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
}

impl UserFull {
    /// Columns in `user_cols!()` order.
    pub fn from_row(row: &Row, with_email: bool) -> AppResult<Self> {
        let id: i64 = row.try_get(0)?;
        let avatar_key: Option<&str> = row.try_get(5)?;
        Ok(UserFull {
            id,
            username: row.try_get(1)?,
            email: if with_email { Some(row.try_get(2)?) } else { None },
            display_name: row.try_get(3)?,
            bio: row.try_get(4)?,
            avatar_url: avatar_key.map(|_| AvatarUrl(id)),
            follower_count: row.try_get(6)?,
            following_count: row.try_get(7)?,
            post_count: row.try_get(8)?,
            created_at: Ts(row.try_get(9)?),
        })
    }
}

// ------------------------------------------------------------------ media

#[derive(Serialize, Debug)]
pub struct MediaSummary {
    pub id: i64,
    pub url: MediaUrl,
    pub thumb_url: MediaUrl,
    pub width: i32,
    pub height: i32,
}

impl MediaSummary {
    pub fn new(id: i64, width: i32, height: i32) -> Self {
        MediaSummary { id, url: MediaUrl(id, "raw"), thumb_url: MediaUrl(id, "thumb"), width, height }
    }
}

#[derive(Serialize, Debug)]
pub struct Media {
    pub id: i64,
    pub url: MediaUrl,
    pub thumb_url: MediaUrl,
    pub width: i32,
    pub height: i32,
    pub content_type: String,
    pub size: i32,
    pub created_at: Ts,
}

// ------------------------------------------------------------------ posts

#[derive(Serialize, Debug)]
pub struct Post {
    pub id: i64,
    pub body: String,
    pub created_at: Ts,
    pub updated_at: Option<Ts>,
    pub author: UserSummary,
    pub media: Option<MediaSummary>,
    pub like_count: i32,
    pub comment_count: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub liked_by_me: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bookmarked_by_me: Option<bool>,
}

impl Post {
    /// Post projection columns (SPEC §8). `with_me` = the two EXISTS columns are present
    /// (Post); otherwise it is a PublicPost.
    pub fn from_row(row: &Row, with_me: bool) -> AppResult<Self> {
        let media_id: Option<i64> = row.try_get(10)?;
        let media = match media_id {
            Some(mid) => Some(MediaSummary::new(mid, row.try_get(11)?, row.try_get(12)?)),
            None => None,
        };
        let updated_at: Option<OffsetDateTime> = row.try_get(3)?;
        Ok(Post {
            id: row.try_get(0)?,
            body: row.try_get(1)?,
            created_at: Ts(row.try_get(2)?),
            updated_at: updated_at.map(Ts),
            like_count: row.try_get(4)?,
            comment_count: row.try_get(5)?,
            author: UserSummary::from_row(row, 6)?,
            media,
            liked_by_me: if with_me { Some(row.try_get(13)?) } else { None },
            bookmarked_by_me: if with_me { Some(row.try_get(14)?) } else { None },
        })
    }

    pub fn from_rows(rows: &[Row], with_me: bool) -> AppResult<Vec<Self>> {
        rows.iter().map(|r| Post::from_row(r, with_me)).collect()
    }
}

// ------------------------------------------------------------------ comments, notifications, messages

#[derive(Serialize, Debug)]
pub struct Comment {
    pub id: i64,
    pub post_id: i64,
    pub author: UserSummary,
    pub body: String,
    pub created_at: Ts,
}

impl Comment {
    /// Columns: id, post_id, body, created_at, u.id, u.username, u.display_name, u.avatar_key
    pub fn from_row(row: &Row) -> AppResult<Self> {
        Ok(Comment {
            id: row.try_get(0)?,
            post_id: row.try_get(1)?,
            body: row.try_get(2)?,
            created_at: Ts(row.try_get(3)?),
            author: UserSummary::from_row(row, 4)?,
        })
    }
}

#[derive(Serialize, Debug)]
pub struct Notification {
    pub id: i64,
    #[serde(rename = "type")]
    pub kind: String,
    pub actor: UserSummary,
    pub post_id: Option<i64>,
    pub created_at: Ts,
    pub read: bool,
}

#[derive(Serialize, Debug)]
pub struct Message {
    pub id: i64,
    pub sender_id: i64,
    pub recipient_id: i64,
    pub body: String,
    pub created_at: Ts,
    pub read_at: Option<Ts>,
}

impl Message {
    /// Columns: id, sender_id, recipient_id, body, created_at, read_at
    pub fn from_row(row: &Row) -> AppResult<Self> {
        let read_at: Option<OffsetDateTime> = row.try_get(5)?;
        Ok(Message {
            id: row.try_get(0)?,
            sender_id: row.try_get(1)?,
            recipient_id: row.try_get(2)?,
            body: row.try_get(3)?,
            created_at: Ts(row.try_get(4)?),
            read_at: read_at.map(Ts),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ts_truncates_micros() {
        let dt = time::Date::from_calendar_date(2026, time::Month::December, 5)
            .unwrap()
            .with_hms_micro(14, 1, 5, 590_999)
            .unwrap()
            .assume_utc();
        assert_eq!(&format_ts(&dt), b"2026-12-05T14:01:05.590Z");
    }
}
