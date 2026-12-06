//! PostgreSQL pool: tokio-postgres + deadpool-postgres, prepared-statement cache per connection.

use std::str::FromStr;
use std::time::Duration;

use deadpool_postgres::{Manager, ManagerConfig, Pool, RecyclingMethod, Runtime};
use tokio_postgres::NoTls;

pub fn create_pool(url: &str, max: usize) -> Result<Pool, String> {
    let mut pg = tokio_postgres::Config::from_str(url).map_err(|e| format!("invalid DATABASE_URL: {e}"))?;
    // Server already runs with statement_timeout=30s; set it per session too (SPEC §9).
    pg.options("-c statement_timeout=30000");
    pg.application_name("social-rust");
    pg.connect_timeout(Duration::from_secs(5));
    let mgr = Manager::from_config(pg, NoTls, ManagerConfig { recycling_method: RecyclingMethod::Fast });
    Pool::builder(mgr)
        .max_size(max)
        .runtime(Runtime::Tokio1)
        .wait_timeout(Some(Duration::from_secs(30)))
        .create_timeout(Some(Duration::from_secs(5)))
        .recycle_timeout(Some(Duration::from_secs(5)))
        .build()
        .map_err(|e| format!("pool build: {e}"))
}
