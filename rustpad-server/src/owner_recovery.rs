//! Offline host-authorized owner MFA recovery. Never initialize the normal
//! application database, keystore, blob store, or network server in this mode.

use std::{str::FromStr, time::Duration};

use anyhow::{bail, Result};
use sqlx::{
    sqlite::{SqliteConnectOptions, SqliteConnection},
    ConnectOptions, Connection,
};

pub(super) async fn reset(sqlite_uri: &str) -> Result<u64> {
    // A recovery must target an existing, initialized on-disk control DB.
    // Do not run migrations, generate keys, or bootstrap users. Opening an
    // in-memory/temporary URI is rejected by database_list before any write.
    let mut options = SqliteConnectOptions::from_str(sqlite_uri)?
        .create_if_missing(false)
        .busy_timeout(Duration::from_secs(5));
    options.disable_statement_logging();
    let mut connection = SqliteConnection::connect_with(&options).await?;
    let databases: Vec<(i64, String, String)> = sqlx::query_as("PRAGMA database_list")
        .fetch_all(&mut connection)
        .await?;
    if !databases
        .iter()
        .any(|(_, name, file)| name == "main" && !file.is_empty())
    {
        bail!("owner recovery requires an existing on-disk database");
    }

    let mut tx = connection.begin().await?;
    // Refuse an unrelated, older, newer, or partially migrated database.
    // Compare exactly the migrations embedded in this binary, read-only; an
    // operator should use the matching reviewed image, not silently upgrade.
    let applied: Vec<(i64, bool, Vec<u8>)> =
        sqlx::query_as("SELECT version, success, checksum FROM _sqlx_migrations ORDER BY version")
            .fetch_all(&mut *tx)
            .await?;
    let embedded = sqlx::migrate!();
    let expected: Vec<_> = embedded
        .iter()
        .filter(|migration| !migration.migration_type.is_down_migration())
        .collect();
    if applied.len() != expected.len()
        || applied
            .iter()
            .zip(expected)
            .any(|((version, success, checksum), migration)| {
                !*success
                    || *version != migration.version
                    || checksum.as_slice() != migration.checksum.as_ref()
            })
    {
        bail!("owner recovery requires the matching initialized schema");
    }

    // All matching root sessions must be invalidated along with their
    // factors. Never mutate a non-root account or any other application data.
    // Both writes share this transaction; a failure rolls them both back.
    let owners = sqlx::query(
        "UPDATE users SET totp_secret=NULL, totp_secret_cipher=NULL, totp_enabled=0 \
         WHERE role='root'",
    )
    .execute(&mut *tx)
    .await?
    .rows_affected();
    if owners == 0 {
        bail!("owner recovery found no existing root accounts");
    }
    sqlx::query("DELETE FROM session WHERE user_id IN (SELECT id FROM users WHERE role='root')")
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(owners)
}
