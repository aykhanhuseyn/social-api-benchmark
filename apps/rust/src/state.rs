use std::sync::Arc;

use deadpool_postgres::Pool;
use tokio::sync::Semaphore;

use crate::auth::Jwt;
use crate::cache::Cache;
use crate::storage::Storage;

#[derive(Clone)]
pub struct AppState(pub Arc<Inner>);

pub struct Inner {
    pub pool: Pool,
    pub cache: Cache,
    pub storage: Storage,
    pub jwt: Jwt,
    /// bcrypt hash of a random password; used for unknown-user logins (timing).
    pub dummy_hash: String,
    /// Bounds concurrent image decodes (memory guard: a 4096x4096 RGBA decode is 64 MiB).
    /// Owned permits are moved into the blocking task, so the bound holds even when the client
    /// disconnects and the request future is dropped mid-decode.
    pub image_permits: Arc<Semaphore>,
}

impl std::ops::Deref for AppState {
    type Target = Inner;
    fn deref(&self) -> &Inner {
        &self.0
    }
}
