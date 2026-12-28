//! Self-service TOTP updates are conditional on the credential snapshot and
//! the exact initiating session that authorized them. Secrets stay sealed.
use super::{Database, User};
use crate::keystore;
use anyhow::Result;

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum MfaWrite {
    Applied,
    Conflict,
    Unauthorized,
}

impl Database {
    /// Store a new pending factor only while the account remains disabled and
    /// the observed enrollment/credentials are unchanged. Never overwrite an
    /// active factor, even if its existing seed cannot be opened.
    pub(crate) async fn set_totp_pending(
        &self,
        expected: &User,
        session: &str,
        secret: &str,
    ) -> Result<MfaWrite> {
        if expected.totp_enabled {
            return Ok(MfaWrite::Conflict);
        }
        let cipher = keystore::seal(keystore::TOTP, secret)
            .ok_or_else(|| anyhow::anyhow!("no data key available to seal a TOTP seed"))?;
        self.write_totp_cas(expected, session, Some(&cipher), false)
            .await
    }

    /// Enable precisely the pending encrypted seed whose code the caller
    /// verified. A second setup or another enrollment invalidates that proof.
    pub(crate) async fn enable_totp(&self, expected: &User, session: &str) -> Result<MfaWrite> {
        if expected.totp_enabled || expected.totp_secret_cipher.is_none() {
            return Ok(MfaWrite::Conflict);
        }
        self.write_totp_cas(
            expected,
            session,
            expected.totp_secret_cipher.as_deref(),
            true,
        )
        .await
    }

    /// Clear only the factor and credentials the user actually confirmed with
    /// their password, not an enrollment or password changed since that check.
    pub(crate) async fn clear_totp(&self, expected: &User, session: &str) -> Result<MfaWrite> {
        self.write_totp_cas(expected, session, None, false).await
    }

    async fn write_totp_cas(
        &self,
        expected: &User,
        session: &str,
        cipher: Option<&str>,
        enabled: bool,
    ) -> Result<MfaWrite> {
        // No cache refill may read the pre-mutation credential between wipe
        // and the SQLite commit. Access-gated callers use this lock order:
        // access gate, auth cache barrier, single control DB connection.
        let _restore = self.auth.restore.write().await;
        self.auth.wipe();
        let result = sqlx::query(
            "UPDATE users SET totp_secret=NULL,totp_secret_cipher=?1,totp_enabled=?2 \
             WHERE id=?3 AND email=?4 AND password_hash=?5 AND totp_enabled=?6 \
             AND totp_secret_cipher IS ?7 AND role=?8 AND org_id IS ?9 \
             AND EXISTS(SELECT 1 FROM session s WHERE s.token_digest=?10 AND s.user_id=users.id \
               AND s.expires_at>CAST(strftime('%s','now') AS INTEGER))",
        )
        .bind(cipher)
        .bind(enabled)
        .bind(expected.id)
        .bind(&expected.email)
        .bind(&expected.password_hash)
        .bind(expected.totp_enabled)
        .bind(expected.totp_secret_cipher.as_deref())
        .bind(&expected.role)
        .bind(expected.org_id)
        .bind(crate::auth::session_token_digest(session))
        .execute(&self.pool)
        .await?;
        if result.rows_affected() == 1 {
            return Ok(MfaWrite::Applied);
        }
        // The CAS itself is the authorization boundary; this second read only
        // distinguishes a revoked/expired session from a changed snapshot.
        let live: i64 = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM session s JOIN users u ON u.id=s.user_id \
             WHERE s.token_digest=? AND s.user_id=? AND s.expires_at>CAST(strftime('%s','now') AS INTEGER))",
        )
        .bind(crate::auth::session_token_digest(session))
        .bind(expected.id)
        .fetch_one(&self.pool)
        .await?;
        Ok(if live != 0 {
            MfaWrite::Conflict
        } else {
            MfaWrite::Unauthorized
        })
    }
}
