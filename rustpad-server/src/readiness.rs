//! A small, unauthenticated control-database readiness signal for operators.
//! It must not queue behind authenticated traffic or expose storage details.

use std::{future::Future, sync::Arc, time::Duration};
use tokio::sync::Semaphore;
use warp::{
    filters::BoxedFilter,
    http::{header, HeaderValue, Method, StatusCode},
    path::Tail,
    reply::Response,
    Filter, Reply,
};

use crate::database::Database;

const READ_BUDGET: Duration = Duration::from_secs(1);

pub(crate) fn routes(db: Database) -> BoxedFilter<(Response,)> {
    // Reserve just the exact "ready" API segment. Return a real 404 for
    // extra segments and 405 for other methods, rather than letting the
    // outer SPA fallback serve a successful HTML document.
    let slot = Arc::new(Semaphore::new(1));
    warp::path("ready")
        .and(warp::path::tail())
        .and(warp::method())
        .and(warp::any().map(move || db.clone()))
        .and(warp::any().map(move || slot.clone()))
        .then(check)
        .boxed()
}

async fn check(tail: Tail, method: Method, db: Database, slot: Arc<Semaphore>) -> Response {
    let (status, message) = if !tail.as_str().is_empty() {
        (StatusCode::NOT_FOUND, "not found\n")
    } else if method != Method::GET && method != Method::HEAD {
        (StatusCode::METHOD_NOT_ALLOWED, "method not allowed\n")
    } else if read_ready(db.read_only(), &slot).await {
        (StatusCode::OK, "ready\n")
    } else {
        (StatusCode::SERVICE_UNAVAILABLE, "not ready\n")
    };

    let head = method == Method::HEAD;
    let mut response =
        warp::reply::with_status(if head { "" } else { message }, status).into_response();
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response.headers_mut().insert(
        header::CONTENT_LENGTH,
        HeaderValue::from_str(&message.len().to_string()).expect("decimal length is valid"),
    );
    if status == StatusCode::METHOD_NOT_ALLOWED {
        response
            .headers_mut()
            .insert(header::ALLOW, HeaderValue::from_static("GET, HEAD"));
    }
    response
}

async fn read_ready(pool: &sqlx::SqlitePool, slot: &Semaphore) -> bool {
    // Admit at most one probe at a time. Health probes are deliberately lower
    // priority than user requests: try_acquire neither waits for a connection
    // nor jumps queued waiters. A cold pool (after an idle connection was
    // reaped) may open one connection under the same short request budget.
    // The query reads the real control schema without collecting account data.
    let Ok(_slot) = slot.try_acquire() else {
        return false;
    };
    bounded_read(async {
        let mut conn = match pool.try_acquire() {
            Some(conn) => conn,
            None if pool.size() == 0 && !pool.is_closed() => match pool.acquire().await {
                Ok(conn) => conn,
                Err(_) => return false,
            },
            None => return false,
        };
        sqlx::query("SELECT 1 FROM users LIMIT 1")
            .fetch_optional(&mut *conn)
            .await
            .is_ok()
    })
    .await
}

/// Bound the request duration: dropping the read future is not a guarantee
/// that a SQLite worker blocked in native I/O has physically stopped.
async fn bounded_read(read: impl Future<Output = bool>) -> bool {
    matches!(tokio::time::timeout(READ_BUDGET, read).await, Ok(true))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn stalled_read_times_out_and_drops_the_request_future() {
        use std::sync::atomic::{AtomicBool, Ordering};
        struct MarkDrop<'a>(&'a AtomicBool);
        impl Drop for MarkDrop<'_> {
            fn drop(&mut self) {
                self.0.store(true, Ordering::Relaxed);
            }
        }
        let dropped = AtomicBool::new(false);
        let guard = MarkDrop(&dropped);
        let started = tokio::time::Instant::now();
        assert!(!bounded_read(async move {
            let _guard = guard;
            std::future::pending::<bool>().await
        })
        .await);
        assert!(dropped.load(Ordering::Relaxed));
        let elapsed = started.elapsed();
        assert!(elapsed >= READ_BUDGET && elapsed <= READ_BUDGET + Duration::from_millis(100));
    }

    #[tokio::test]
    async fn an_idle_reaped_pool_can_become_read_ready_again() -> anyhow::Result<()> {
        // Recreate the shape of an idle, reaped file-backed pool without
        // sleeping for the real idle timeout or touching an operator file.
        let dir = tempfile::tempdir()?;
        let uri = format!("sqlite://{}", dir.path().join("ready.db").display());
        let db = Database::new(&uri).await?;
        db.read_only().close().await;
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .min_connections(0)
            .max_connections(1)
            .connect_lazy(&uri)?;
        assert_eq!(pool.size(), 0);
        let slot = Semaphore::new(1);
        assert!(read_ready(&pool, &slot).await);
        let held = slot.try_acquire()?;
        assert!(!read_ready(&pool, &slot).await);
        drop(held);
        pool.close().await;
        Ok(())
    }
}
