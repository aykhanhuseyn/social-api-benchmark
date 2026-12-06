//! Social API benchmark — Rust implementation (axum + tokio + tokio-postgres).

#[global_allocator]
static GLOBAL: mimalloc::MiMalloc = mimalloc::MiMalloc;

/// UserPublic / Me columns, in `models::UserFull::from_row` order.
macro_rules! user_cols {
    () => {
        "id, username, email, display_name, bio, avatar_key, follower_count, following_count, post_count, created_at"
    };
}

/// Post projection (SPEC §8) with `$1` = me. Column order matches `models::Post::from_row`.
macro_rules! post_select {
    () => {
        "SELECT p.id, p.body, p.created_at, p.updated_at, p.like_count, p.comment_count, \
         u.id AS author_id, u.username, u.display_name, u.avatar_key, \
         m.id AS media_id, m.width AS media_width, m.height AS media_height, \
         EXISTS (SELECT 1 FROM likes l WHERE l.post_id = p.id AND l.user_id = $1) AS liked_by_me, \
         EXISTS (SELECT 1 FROM bookmarks b WHERE b.post_id = p.id AND b.user_id = $1) AS bookmarked_by_me \
         FROM posts p JOIN users u ON u.id = p.user_id LEFT JOIN media m ON m.id = p.media_id "
    };
}

mod auth;
mod cache;
mod config;
mod db;
mod error;
mod extract;
mod imaging;
mod models;
mod pdf;
mod routes;
mod state;
mod storage;

use std::future::Future;
use std::sync::Arc;
use std::time::{Duration, Instant};

use std::pin::pin;

use hyper_util::rt::{TokioIo, TokioTimer};
use hyper_util::server::graceful::GracefulShutdown;
use hyper_util::service::TowerToHyperService;
use tokio::sync::Semaphore;

use crate::state::{AppState, Inner};

const HEADER_READ_TIMEOUT: Duration = Duration::from_secs(30);

fn main() {
    let cfg = match config::Config::from_env() {
        Ok(c) => c,
        Err(e) => {
            eprintln!("config error: {e}");
            std::process::exit(1);
        }
    };
    // cgroup-quota aware (docker `cpus: 2` -> 2).
    let cpus = std::thread::available_parallelism().map_or(2, std::num::NonZero::get);
    let workers = std::env::var("WORKER_THREADS")
        .ok()
        .and_then(|v| v.parse::<usize>().ok())
        .filter(|n| *n > 0)
        .unwrap_or(cpus);
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(workers)
        // bcrypt / image work; keeps memory and context switches bounded on 2 vCPU.
        .max_blocking_threads(cpus * 4)
        .enable_all()
        .build();
    let rt = match rt {
        Ok(rt) => rt,
        Err(e) => {
            eprintln!("runtime error: {e}");
            std::process::exit(1);
        }
    };
    if let Err(e) = rt.block_on(run(cfg, cpus, workers)) {
        eprintln!("fatal: {e}");
        std::process::exit(1);
    }
}

/// Retries `f` until it succeeds or 60 s have passed (SPEC §1 startup).
async fn retry<T, F, Fut>(what: &str, mut f: F) -> Result<T, String>
where
    F: FnMut() -> Fut,
    Fut: Future<Output = Result<T, String>>,
{
    let start = Instant::now();
    loop {
        match f().await {
            Ok(v) => return Ok(v),
            Err(e) if start.elapsed() < Duration::from_secs(60) => {
                eprintln!("{what} not ready: {e}; retrying");
                tokio::time::sleep(Duration::from_secs(1)).await;
            }
            Err(e) => return Err(format!("{what}: {e}")),
        }
    }
}

async fn run(cfg: config::Config, cpus: usize, workers: usize) -> Result<(), String> {
    let pool = db::create_pool(&cfg.database_url, cfg.db_pool_max)?;
    retry("postgres", || async {
        let c = pool.get().await.map_err(|e| e.to_string())?;
        c.simple_query("SELECT 1").await.map_err(|e| e.to_string())?;
        Ok(())
    })
    .await?;

    let cache = retry("redis", || cache::Cache::connect(&cfg.redis_url)).await?;

    let storage = storage::Storage::new(&cfg)?;
    retry("s3", || storage.ensure_bucket()).await?;

    let dummy_hash = tokio::task::spawn_blocking(|| {
        let pw = uuid::Uuid::new_v4().to_string();
        bcrypt::hash(pw, auth::BCRYPT_COST)
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())?;

    let state = AppState(Arc::new(Inner {
        pool,
        cache,
        storage,
        jwt: auth::Jwt::new(&cfg.jwt_secret)?,
        dummy_hash,
        image_permits: Arc::new(Semaphore::new(cpus.max(1))),
    }));

    let app = routes::router(state);
    let listener = tokio::net::TcpListener::bind(("0.0.0.0", cfg.port))
        .await
        .map_err(|e| format!("bind :{}: {e}", cfg.port))?;
    eprintln!("social-rust listening on :{} (workers={workers}, cpus={cpus}, db_pool_max={})", cfg.port, cfg.db_pool_max);
    serve(listener, app).await;
    Ok(())
}

/// HTTP/1.1-only accept loop (hyper directly, not `axum::serve`) so we can set a
/// header-read / keep-alive idle timeout (slowloris guard; `axum::serve` sets no timer) and drain
/// in-flight requests on SIGTERM.
async fn serve(listener: tokio::net::TcpListener, app: axum::Router) {
    let mut http = hyper::server::conn::http1::Builder::new();
    http.timer(TokioTimer::new())
        .keep_alive(true)
        // Covers the wait for the next request head on a kept-alive connection too
        // (nginx closes idle upstream connections after 5 s, so this never races it).
        .header_read_timeout(HEADER_READ_TIMEOUT);
    let graceful = GracefulShutdown::new();
    let mut shutdown = pin!(shutdown_signal());
    loop {
        tokio::select! {
            accepted = listener.accept() => {
                let tcp = match accepted {
                    Ok((tcp, _)) => tcp,
                    Err(e) => {
                        // EMFILE & co: back off instead of spinning.
                        eprintln!("accept error: {e}");
                        tokio::time::sleep(Duration::from_millis(50)).await;
                        continue;
                    }
                };
                let _ = tcp.set_nodelay(true);
                let conn = http.serve_connection(TokioIo::new(tcp), TowerToHyperService::new(app.clone()));
                let conn = graceful.watch(conn);
                tokio::spawn(async move {
                    // Client resets / timeouts are normal; not logged (no per-request logging).
                    let _ = conn.await;
                });
            }
            () = &mut shutdown => break,
        }
    }
    drop(listener);
    // Idle connections close at once; in-flight requests get up to 20 s (Docker kills after 10 s by default).
    if tokio::time::timeout(Duration::from_secs(20), graceful.shutdown()).await.is_err() {
        eprintln!("shutdown: timed out waiting for connections");
    }
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let term = async {
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut s) => {
                s.recv().await;
            }
            Err(_) => std::future::pending::<()>().await,
        }
    };
    #[cfg(not(unix))]
    let term = std::future::pending::<()>();
    tokio::select! {
        () = ctrl_c => {},
        () = term => {},
    }
    eprintln!("shutdown signal received; draining");
}
