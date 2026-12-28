//! Exercise the public route through the complete server filter, with a
//! disposable database. No real account, external request or container.

use anyhow::Result;
use rustpad_server::{database::Database, server, ServerConfig};
use std::time::Duration;
use warp::http::StatusCode;

// SQLx returns checked-out connections to the idle pool asynchronously. Wait
// only in test setup/recovery; the production probe never waits for the pool.
async fn idle(db: &Database) {
    tokio::time::timeout(Duration::from_secs(3), async {
        while db.read_only().num_idle() == 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("synthetic database connection returned to pool");
}

#[tokio::test]
async fn readiness_checks_current_control_reads_without_authentication_or_queueing() -> Result<()> {
    let db = Database::new("sqlite::memory:").await?;
    let filter = server(ServerConfig {
        expiry_days: 1,
        database: Some(db.clone()),
        databases: None,
    });
    idle(&db).await;
    // Initial empty users table is readable; readiness is not owner setup.
    assert_eq!(db.count_users().await?, 0);
    idle(&db).await;
    let healthy = warp::test::request().path("/api/ready").reply(&filter).await;
    assert_eq!(healthy.status(), StatusCode::OK);
    assert_eq!(healthy.body(), "ready\n");
    assert_eq!(healthy.headers()["cache-control"], "no-store");
    assert!(!healthy.headers().contains_key("set-cookie"));

    idle(&db).await;
    let head = warp::test::request()
        .method("HEAD")
        .path("/api/ready")
        .reply(&filter)
        .await;
    assert_eq!(head.status(), StatusCode::OK);
    assert!(head.body().is_empty());
    assert_eq!(head.headers()["content-length"], "6");
    assert_eq!(head.headers()["cache-control"], "no-store");

    // Hold the only application connection, like a running write or VACUUM.
    // The probe must return promptly; it must not add a waiting connection
    // request to the application queue.
    let held = db.read_only().acquire().await?;
    let busy = tokio::time::timeout(
        Duration::from_secs(1),
        warp::test::request().path("/api/ready").reply(&filter),
    )
    .await?;
    assert_eq!(busy.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(busy.body(), "not ready\n");
    assert_eq!(busy.headers()["cache-control"], "no-store");
    let busy_head = warp::test::request()
        .method("HEAD")
        .path("/api/ready")
        .reply(&filter)
        .await;
    assert_eq!(busy_head.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert!(busy_head.body().is_empty());
    assert_eq!(busy_head.headers()["content-length"], "10");

    let method = warp::test::request()
        .method("POST")
        .path("/api/ready")
        .reply(&filter)
        .await;
    assert_eq!(method.status(), StatusCode::METHOD_NOT_ALLOWED);
    assert_eq!(method.headers()["allow"], "GET, HEAD");
    let nested = warp::test::request()
        .path("/api/ready/extra")
        .reply(&filter)
        .await;
    assert_eq!(nested.status(), StatusCode::NOT_FOUND);
    assert_eq!(nested.body(), "not found\n");
    drop(held);

    idle(&db).await;
    // GET /api/ready must not make other API endpoints public.
    let stats = warp::test::request().path("/api/stats").reply(&filter).await;
    assert_eq!(stats.status(), StatusCode::UNAUTHORIZED);
    idle(&db).await;
    let recovered = warp::test::request().path("/api/ready").reply(&filter).await;
    assert_eq!(recovered.status(), StatusCode::OK);

    // The actual query, not merely a connection handle, determines readiness.
    // Rename the table in the disposable in-memory fixture only.
    sqlx::query("ALTER TABLE users RENAME TO unavailable_users")
        .execute(db.write())
        .await?;
    idle(&db).await;
    let schema_unavailable = warp::test::request().path("/api/ready").reply(&filter).await;
    assert_eq!(schema_unavailable.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(schema_unavailable.body(), "not ready\n");
    assert_eq!(schema_unavailable.headers()["cache-control"], "no-store");

    Ok(())
}
