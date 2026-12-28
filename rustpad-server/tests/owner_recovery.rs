//! Binary-level host maintenance tests. Only disposable fixture accounts and
//! SQLite files are involved, with no live listener, provider, or real key.
use anyhow::Result;
use sqlx::{sqlite::SqliteConnectOptions, Connection, SqliteConnection};
use std::{
    path::Path,
    process::{Command, Output, Stdio},
};

struct Fixture {
    directory: tempfile::TempDir,
    uri: String,
}

impl Fixture {
    async fn new() -> Result<Self> {
        let directory = tempfile::tempdir()?;
        let path = directory.path().join("control.db");
        let uri = format!("sqlite://{}", path.display());
        let mut db =
            SqliteConnection::connect_with(&SqliteConnectOptions::new().filename(&path).create_if_missing(true))
                .await?;
        sqlx::migrate!().run(&mut db).await?;
        sqlx::query(
            "INSERT INTO users (id,email,name,password_hash,role,totp_secret,totp_secret_cipher,totp_enabled) VALUES \
             (1,'fixture-root-1','Root 1','hash-a','root','old-a','sealed-a',1), \
             (2,'fixture-root-2','Root 2','hash-b','root',NULL,'sealed-b',0), \
             (3,'fixture-member','Member','hash-c','user','old-c','sealed-c',1)",
        )
        .execute(&mut db)
        .await?;
        for (id, digit) in [(1, "a"), (1, "b"), (2, "c"), (3, "d")] {
            sqlx::query("INSERT INTO session (token_digest,user_id,expires_at) VALUES (?1,?2,1)")
                .bind(digit.repeat(64))
                .bind(id)
                .execute(&mut db)
                .await?;
        }
        db.close().await?;
        Ok(Self { directory, uri })
    }

    async fn connection(&self) -> Result<SqliteConnection> {
        Ok(SqliteConnection::connect(&self.uri).await?)
    }

    async fn users(&self) -> Result<Vec<(i64, String, String, Option<String>, Option<String>, bool)>> {
        Ok(sqlx::query_as(
            "SELECT id, password_hash, role, totp_secret, totp_secret_cipher, totp_enabled FROM users ORDER BY id",
        )
        .fetch_all(&mut self.connection().await?)
        .await?)
    }

    async fn session_owners(&self) -> Result<Vec<i64>> {
        Ok(sqlx::query_scalar("SELECT user_id FROM session ORDER BY user_id")
            .fetch_all(&mut self.connection().await?)
            .await?)
    }

    fn run(&self, flag: Option<&str>) -> Result<Output> {
        invoke(self.directory.path(), &self.uri, flag)
    }

    fn assert_no_startup_artifacts(&self) {
        // The app's normal keystore and filesystem initialization must not
        // run even when operator configuration includes bootstrap settings.
        assert!(!self.directory.path().join("control.db.key").exists());
        assert!(!self.directory.path().join("blobs").exists());
        assert!(!self.directory.path().join("orgs").exists());
    }
}

fn invoke(directory: &Path, uri: &str, flag: Option<&str>) -> Result<Output> {
    let mut command = Command::new(env!("CARGO_BIN_EXE_rustpad-server"));
    command.env_clear().current_dir(directory)
        .env("SQLITE_URI", uri)
        // Deliberately invalid normal startup settings. Recovery must run
        // before these are read; non-recovery paths fail before listening.
        .env("PORT", "fixture-invalid")
        .env("BLOB_BACKEND", "fixture-invalid")
        .env("ADMIN_USERNAME", "fixture-unused")
        .env("ADMIN_PASSWORD", "synthetic-not-logged-maintenance")
        .env("RUST_LOG", "warn")
        .stdin(Stdio::null());
    if let Some(flag) = flag {
        command.env("OWNER_2FA_RESET", flag);
    }
    let output = command.output()?;
    assert!(!String::from_utf8_lossy(&output.stderr).contains("synthetic-not-logged-maintenance"));
    assert!(!String::from_utf8_lossy(&output.stderr).contains(uri));
    Ok(output)
}

#[tokio::test]
async fn exact_one_recovers_existing_root_factors_and_sessions_and_exits_before_normal_startup() -> Result<()> {
    let fixture = Fixture::new().await?;
    let before = fixture.users().await?;
    let output = fixture.run(Some("1"))?;
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    assert!(String::from_utf8_lossy(&output.stderr).contains("for 2 owner account(s)"));
    let after = fixture.users().await?;
    assert_eq!(after[0], (1, "hash-a".into(), "root".into(), None, None, false));
    assert_eq!(after[1], (2, "hash-b".into(), "root".into(), None, None, false));
    assert_eq!(after[2], before[2], "member credentials must remain unchanged");
    assert_eq!(fixture.session_owners().await?, vec![3]);
    fixture.assert_no_startup_artifacts();
    Ok(())
}

#[tokio::test]
async fn absent_empty_and_zero_are_inert_and_malformed_flags_fail_before_startup() -> Result<()> {
    let fixture = Fixture::new().await?;
    let before = fixture.users().await?;
    for flag in [None, Some(""), Some("0")] {
        let output = fixture.run(flag)?;
        assert!(!output.status.success());
        assert!(String::from_utf8_lossy(&output.stderr).contains("Unable to parse PORT"));
        assert_eq!(fixture.users().await?, before);
        assert_eq!(fixture.session_owners().await?, vec![1, 1, 2, 3]);
    }
    for flag in ["true", "yes", " 1", "1 ", "01", "fixture-unknown"] {
        let output = fixture.run(Some(flag))?;
        assert_eq!(output.status.code(), Some(2));
        assert!(String::from_utf8_lossy(&output.stderr).contains("OWNER_2FA_RESET must be unset"));
        assert!(!String::from_utf8_lossy(&output.stderr).contains("Unable to parse PORT"));
        assert!(!String::from_utf8_lossy(&output.stderr).contains("fixture-unknown"));
        assert_eq!(fixture.users().await?, before);
        assert_eq!(fixture.session_owners().await?, vec![1, 1, 2, 3]);
    }
    // An implicit file setting must not enter recovery: the embedded
    // entrypoint sees only the explicit process environment before Caddy.
    std::fs::write(fixture.directory.path().join(".env"), "OWNER_2FA_RESET=1\n")?;
    let implicit = fixture.run(None)?;
    assert!(!implicit.status.success());
    assert!(String::from_utf8_lossy(&implicit.stderr).contains("Unable to parse PORT"));
    assert_eq!(fixture.users().await?, before);
    assert_eq!(fixture.session_owners().await?, vec![1, 1, 2, 3]);
    fixture.assert_no_startup_artifacts();
    Ok(())
}

#[tokio::test]
async fn recovery_refuses_missing_memory_wrong_schema_and_rootless_databases() -> Result<()> {
    let fixture = Fixture::new().await?;
    let before = fixture.users().await?;
    let missing = fixture.directory.path().join("never-created.db");
    let uri = format!("sqlite://{}?mode=rwc", missing.display());
    assert_eq!(invoke(fixture.directory.path(), &uri, Some("1"))?.status.code(), Some(2));
    assert!(!missing.exists());
    assert_eq!(invoke(fixture.directory.path(), "sqlite::memory:", Some("1"))?.status.code(), Some(2));
    let mut db = fixture.connection().await?;
    let migration: (i64, Vec<u8>) = sqlx::query_as("SELECT version, checksum FROM _sqlx_migrations ORDER BY version DESC LIMIT 1")
        .fetch_one(&mut db).await?;
    sqlx::query("UPDATE _sqlx_migrations SET checksum=x'00' WHERE version=?1")
        .bind(migration.0).execute(&mut db).await?;
    assert_eq!(fixture.run(Some("1"))?.status.code(), Some(2));
    assert_eq!(fixture.users().await?, before);
    assert_eq!(fixture.session_owners().await?, vec![1,1,2,3]);
    sqlx::query("UPDATE _sqlx_migrations SET checksum=?1 WHERE version=?2")
        .bind(migration.1).bind(migration.0).execute(&mut db).await?;
    sqlx::query("DELETE FROM session WHERE user_id IN (1,2)").execute(&mut db).await?;
    sqlx::query("DELETE FROM users WHERE role='root'").execute(&mut db).await?;
    assert_eq!(fixture.run(Some("1"))?.status.code(), Some(2));
    assert_eq!(fixture.users().await?, vec![before[2].clone()]);
    assert_eq!(fixture.session_owners().await?, vec![3]);
    fixture.assert_no_startup_artifacts();
    Ok(())
}

#[tokio::test]
async fn failed_session_revocation_rolls_back_owner_factor_changes() -> Result<()> {
    let fixture = Fixture::new().await?;
    let before = fixture.users().await?;
    let mut db = fixture.connection().await?;
    sqlx::query("CREATE TRIGGER fixture_failure BEFORE DELETE ON session WHEN OLD.user_id=1 BEGIN SELECT RAISE(ABORT,'synthetic rollback private detail'); END")
        .execute(&mut db).await?;
    let output = fixture.run(Some("1"))?;
    assert_eq!(output.status.code(), Some(2));
    assert!(!String::from_utf8_lossy(&output.stderr).contains("synthetic rollback private detail"));
    assert_eq!(fixture.users().await?, before);
    assert_eq!(fixture.session_owners().await?, vec![1, 1, 2, 3]);
    fixture.assert_no_startup_artifacts();
    Ok(())
}
