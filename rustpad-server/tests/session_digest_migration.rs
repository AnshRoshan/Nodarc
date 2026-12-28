//! Existing raw-cookie rows are invalidated, not converted or dual-read.
use anyhow::Result;
use rustpad_server::database::Database;
use sha2::{Digest, Sha256};
use sqlx::{migrate::Migrator, sqlite::{SqliteConnectOptions, SqlitePoolOptions}};
use std::{borrow::Cow, str::FromStr};

#[tokio::test]
async fn migrate_legacy_sessions_then_reopen_new_digest_sessions() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let uri = format!("sqlite://{}", dir.path().join("fixture.db").display());
    let options = SqliteConnectOptions::from_str(&uri)?.create_if_missing(true);
    let pool = SqlitePoolOptions::new().max_connections(1).connect_with(options).await?;
    let all = sqlx::migrate!();
    let legacy = Migrator {
        migrations: Cow::Owned(all.iter().filter(|m| m.version <= 44).cloned().collect()),
        ignore_missing: false,
        locking: true,
    };
    legacy.run(&pool).await?;
    sqlx::query("INSERT INTO users(email,name,password_hash,role) VALUES('fixture-owner','Owner','fixture-hash','root')")
        .execute(&pool).await?;
    let owner: i64 = sqlx::query_scalar("SELECT id FROM users WHERE email='fixture-owner'")
        .fetch_one(&pool).await?;
    let legacy_token = "1".repeat(64);
    sqlx::query("INSERT INTO session(token,user_id,expires_at) VALUES(?,?,?)")
        .bind(&legacy_token).bind(owner).bind(i64::MAX).execute(&pool).await?;
    pool.close().await;

    // Normal startup runs the embedded migration against the real old schema.
    let db = Database::new(&uri).await?;
    assert_eq!(db.count_users().await?, 1);
    assert_eq!(db.get_user_by_email("fixture-owner").await?.unwrap().id, owner);
    let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM session")
        .fetch_one(db.read_only()).await?;
    assert_eq!(count, 0);
    assert!(db.get_session_user(&legacy_token, 1).await?.is_none());
    let fresh_token = "2".repeat(64);
    let digest = format!("{:x}", Sha256::digest(fresh_token.as_bytes()));
    db.create_session(&fresh_token, owner, i64::MAX).await?;
    let stored: String = sqlx::query_scalar("SELECT token_digest FROM session")
        .fetch_one(db.read_only()).await?;
    assert_eq!(stored, digest);
    assert!(db.get_session_user(&fresh_token, 1).await?.is_some());
    assert!(db.get_session_user(&stored, 1).await?.is_none());
    db.read_only().close().await;

    // Applying migrations again must not revoke a newly issued session.
    let reopened = Database::new(&uri).await?;
    assert!(reopened.get_session_user(&fresh_token, 1).await?.is_some());
    assert!(reopened.get_session_user(&stored, 1).await?.is_none());
    reopened.delete_session(&fresh_token).await?;
    assert!(reopened.get_session_user(&fresh_token, 1).await?.is_none());
    reopened.read_only().close().await;
    Ok(())
}
