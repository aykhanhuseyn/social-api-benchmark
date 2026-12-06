//! Redis: one multiplexed `ConnectionManager`. All cache ops fail open (SPEC §6).
//! Cache-aside with in-process single-flight (SPEC §6 v1.1) lives here too.

use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use bytes::Bytes;
use redis::aio::{ConnectionManager, ConnectionManagerConfig};
use tokio::sync::watch;

use crate::error::{AppError, AppResult};

/// Outcome of one recomputation, shared with every request that joined the flight.
type FlightResult = Result<Bytes, AppError>;
type FlightRx = watch::Receiver<Option<FlightResult>>;
/// In-flight recomputations by cache key. Coordination only: an entry lives exactly as long as
/// its flight (nothing is kept afterwards, errors are not shared after the flight ends).
type Flights = Arc<Mutex<HashMap<String, FlightRx>>>;

#[derive(Clone)]
pub struct Cache {
    conn: ConnectionManager,
    flights: Flights,
}

/// Removes the flight's map entry when the flight task ends, also if it panics. Compares the
/// channel, so it never removes a newer flight for the same key.
struct FlightGuard {
    flights: Flights,
    key: String,
    rx: FlightRx,
}

impl FlightGuard {
    fn remove(&self) {
        let mut map = self.flights.lock().unwrap_or_else(PoisonError::into_inner);
        if map.get(&self.key).is_some_and(|cur| cur.same_channel(&self.rx)) {
            map.remove(&self.key);
        }
    }
}

impl Drop for FlightGuard {
    fn drop(&mut self) {
        self.remove();
    }
}

const OP_TIMEOUT: Duration = Duration::from_secs(1);

impl Cache {
    pub async fn connect(url: &str) -> Result<Self, String> {
        let client = redis::Client::open(url).map_err(|e| format!("invalid REDIS_URL: {e}"))?;
        let cfg = ConnectionManagerConfig::new()
            .set_connection_timeout(Some(Duration::from_secs(3)))
            .set_response_timeout(Some(OP_TIMEOUT))
            .set_number_of_retries(2);
        let conn = ConnectionManager::new_with_config(client, cfg)
            .await
            .map_err(|e| format!("redis connect: {e}"))?;
        let c = Cache { conn, flights: Arc::default() };
        if !c.ping().await {
            return Err("redis ping failed".into());
        }
        Ok(c)
    }

    async fn run<T: redis::FromRedisValue>(&self, cmd: &redis::Cmd) -> Option<T> {
        let mut conn = self.conn.clone();
        match tokio::time::timeout(OP_TIMEOUT, cmd.query_async::<T>(&mut conn)).await {
            Ok(Ok(v)) => Some(v),
            Ok(Err(e)) => {
                eprintln!("redis error: {e}");
                None
            }
            Err(_) => {
                eprintln!("redis timeout");
                None
            }
        }
    }

    pub async fn get(&self, key: &str) -> Option<Vec<u8>> {
        self.run::<Option<Vec<u8>>>(redis::cmd("GET").arg(key)).await.flatten()
    }

    pub async fn set_ex(&self, key: &str, value: &[u8], ttl_secs: u64) {
        let _ = self.run::<()>(redis::cmd("SET").arg(key).arg(value).arg("EX").arg(ttl_secs)).await;
    }

    pub async fn del(&self, key: &str) {
        let _ = self.run::<i64>(redis::cmd("DEL").arg(key)).await;
    }

    /// INCR + EXPIRE on first hit. Returns the counter, or None if Redis failed.
    pub async fn incr_with_ttl(&self, key: &str, ttl_secs: u64) -> Option<i64> {
        let n = self.run::<i64>(redis::cmd("INCR").arg(key)).await?;
        if n == 1 {
            let _ = self.run::<i64>(redis::cmd("EXPIRE").arg(key).arg(ttl_secs)).await;
        }
        Some(n)
    }

    /// Cache-aside on the exact JSON body with single-flight. Returns the body and whether it
    /// was a Redis HIT.
    ///
    /// On a miss, the first request for `key` spawns `compute` as its own task (the flight) and
    /// every request for the same key — the first one included — waits on a `watch` channel
    /// for the flight's result. Because the computation is a spawned task, a client disconnect
    /// (dropped handler future) neither cancels it nor leaves waiters hanging; if the task
    /// panics, the sender is dropped and waiters get a 500. The map entry is removed before
    /// the result is published, so later misses start a new flight (errors are not reused).
    /// Successful bodies are written to Redis with `ttl_secs`; errors are never cached.
    pub async fn get_or_compute<Fut>(&self, key: String, ttl_secs: u64, compute: Fut) -> (FlightResult, bool)
    where
        Fut: Future<Output = AppResult<Vec<u8>>> + Send + 'static,
    {
        if let Some(body) = self.get(&key).await {
            return (Ok(Bytes::from(body)), true);
        }
        let mut rx = {
            let mut map = self.flights.lock().unwrap_or_else(PoisonError::into_inner);
            if let Some(rx) = map.get(&key) {
                rx.clone()
            } else {
                let (tx, rx) = watch::channel(None);
                map.insert(key.clone(), rx.clone());
                let guard = FlightGuard { flights: Arc::clone(&self.flights), key, rx: rx.clone() };
                let cache = self.clone();
                tokio::spawn(async move {
                    let res = compute.await.map(Bytes::from);
                    if let Ok(body) = &res {
                        cache.set_ex(&guard.key, body, ttl_secs).await;
                    }
                    guard.remove();
                    // No receiver left (all requests gone) is fine.
                    let _ = tx.send(Some(res));
                });
                rx
            }
        };
        let res = match rx.wait_for(Option::is_some).await {
            Ok(v) => v.as_ref().cloned().unwrap_or_else(|| Err(AppError::internal("cache flight: empty result"))),
            Err(_) => Err(AppError::internal("cache flight aborted")),
        };
        (res, false)
    }

    pub async fn ping(&self) -> bool {
        matches!(self.run::<String>(&redis::cmd("PING")).await.as_deref(), Some("PONG"))
    }
}
