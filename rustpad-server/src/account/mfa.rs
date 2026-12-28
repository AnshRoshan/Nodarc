//! Live-session MFA enrollment and removal. Security changes are not based on
//! request-start cached User objects, and a stale proof cannot update a newer
//! credential snapshot.
use super::{err, now_secs};
use crate::{
    auth::{provision_totp, verify_password, verify_totp, DatabaseBusy, Unauthorized},
    database::{Database, MfaWrite, User},
};
use serde::Deserialize;
use serde_json::json;
use tokio::sync::Semaphore;
use warp::{http::StatusCode, reply::Response, Rejection, Reply};

static PASSWORD_CHECKS: Semaphore = Semaphore::const_new(2);

#[derive(Deserialize)]
pub(super) struct CodeReq {
    code: String,
}

#[derive(Deserialize)]
pub(super) struct DisableReq {
    password: String,
}

/// Invoke under the access gate. The final DB update also checks the actual
/// live session, including natural expiration while a request was in flight.
pub(super) async fn actor(db: &Database, session: Option<&str>) -> Result<User, Rejection> {
    let token = session.ok_or_else(|| warp::reject::custom(Unauthorized))?;
    db.fresh_session_user(token, now_secs())
        .await
        .map_err(|e| warp::reject::custom(DatabaseBusy(e)))?
        .ok_or_else(|| warp::reject::custom(Unauthorized))
}

fn no_store(mut response: Response) -> Response {
    response.headers_mut().insert(
        warp::http::header::CACHE_CONTROL,
        warp::http::HeaderValue::from_static("no-store"),
    );
    response
}

fn conflict() -> Response {
    no_store(err(
        StatusCode::CONFLICT,
        "Two-factor settings changed. Reload your settings and try again.",
    ))
}

fn write_result(result: MfaWrite, success: Response) -> Result<Response, Rejection> {
    match result {
        MfaWrite::Applied => Ok(no_store(success)),
        MfaWrite::Conflict => Ok(conflict()),
        MfaWrite::Unauthorized => Err(warp::reject::custom(Unauthorized)),
    }
}

pub(super) async fn setup(session: Option<String>, db: Database) -> Result<Response, Rejection> {
    let token = session
        .as_deref()
        .ok_or_else(|| warp::reject::custom(Unauthorized))?;
    let _gate = crate::access_gate().read().await;
    let user = actor(&db, Some(token)).await?;
    if user.totp_enabled {
        return Ok(no_store(err(
            StatusCode::CONFLICT,
            "Two-factor authentication is already enabled.",
        )));
    }
    let (secret, url) = match provision_totp(&user.email) {
        Ok(v) => v,
        Err(_) => {
            return Ok(no_store(err(
                StatusCode::INTERNAL_SERVER_ERROR,
                "could not start setup",
            )))
        }
    };
    let result = db
        .set_totp_pending(&user, token, &secret)
        .await
        .map_err(|e| warp::reject::custom(DatabaseBusy(e)))?;
    // Return the newly provisioned secret only if the exact pending update
    // committed, and never serve it from a browser/proxy cache.
    match result {
        MfaWrite::Applied => Ok(no_store(
            warp::reply::json(&json!({"secret":secret,"otpauth_url":url})).into_response(),
        )),
        MfaWrite::Conflict => Ok(conflict()),
        MfaWrite::Unauthorized => Err(warp::reject::custom(Unauthorized)),
    }
}

pub(super) async fn enable(
    session: Option<String>,
    db: Database,
    body: CodeReq,
) -> Result<Response, Rejection> {
    let token = session
        .as_deref()
        .ok_or_else(|| warp::reject::custom(Unauthorized))?;
    let _gate = crate::access_gate().read().await;
    let user = actor(&db, Some(token)).await?;
    if user.totp_enabled {
        return Ok(no_store(err(
            StatusCode::CONFLICT,
            "Two-factor authentication is already enabled.",
        )));
    }
    let Some(secret) = user.totp_secret() else {
        return Ok(no_store(err(StatusCode::BAD_REQUEST, "start setup first")));
    };
    if !verify_totp(&secret, &user.email, body.code.trim()) {
        return Ok(no_store(err(
            StatusCode::BAD_REQUEST,
            "that code isn't right — enter the current one",
        )));
    }
    let result = db
        .enable_totp(&user, token)
        .await
        .map_err(|e| warp::reject::custom(DatabaseBusy(e)))?;
    write_result(
        result,
        warp::reply::json(&json!({"ok":true})).into_response(),
    )
}

pub(super) async fn disable(
    session: Option<String>,
    db: Database,
    body: DisableReq,
) -> Result<Response, Rejection> {
    let token = session
        .as_deref()
        .ok_or_else(|| warp::reject::custom(Unauthorized))?;
    // Snapshot the live credential, then release the access lock while bcrypt
    // runs. A bounded blocking worker avoids tying up async workers or allowing
    // unbounded queued password checks from an authenticated client.
    let user = {
        let _gate = crate::access_gate().read().await;
        actor(&db, Some(token)).await?
    };
    let Ok(permit) = PASSWORD_CHECKS.try_acquire() else {
        return Ok(no_store(err(
            StatusCode::TOO_MANY_REQUESTS,
            "please try again shortly",
        )));
    };
    let hash = user.password_hash.clone();
    let password = body.password;
    let verified = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        verify_password(&password, &hash)
    })
    .await;
    let verified = match verified {
        Ok(v) => v,
        Err(_) => {
            return Ok(no_store(err(
                StatusCode::INTERNAL_SERVER_ERROR,
                "could not verify password",
            )))
        }
    };
    if !verified {
        return Ok(no_store(err(
            StatusCode::BAD_REQUEST,
            "password is incorrect",
        )));
    }
    let _gate = crate::access_gate().read().await;
    let result = db
        .clear_totp(&user, token)
        .await
        .map_err(|e| warp::reject::custom(DatabaseBusy(e)))?;
    write_result(
        result,
        warp::reply::json(&json!({"ok":true})).into_response(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;
    use totp_rs::TOTP;
    use warp::Filter;
    type Resp = warp::http::Response<bytes::Bytes>;
    const TOKEN: &str = "fixture-mfa-session";
    const PASSWORD: &str = "fixture-mfa-password";

    struct Fixture {
        _file: tempfile::NamedTempFile,
        db: Database,
        user_id: i64,
    }

    async fn fixture() -> Fixture {
        let file = tempfile::NamedTempFile::new().unwrap();
        let db = Database::new(&format!("sqlite://{}", file.path().display()))
            .await
            .unwrap();
        let org = db
            .create_org("Fixture Org", "fixture-org", 1)
            .await
            .unwrap()
            .id;
        let hash = bcrypt::hash(PASSWORD, 4).unwrap();
        db.create_user_if_absent("fixture-member", "Fixture Member", &hash, "user", Some(org))
            .await
            .unwrap();
        let user = db
            .get_user_by_email("fixture-member")
            .await
            .unwrap()
            .unwrap();
        db.create_session(TOKEN, user.id, now_secs() + 3600)
            .await
            .unwrap();
        Fixture {
            _file: file,
            db,
            user_id: user.id,
        }
    }

    async fn current(f: &Fixture) -> User {
        f.db.admin_target(f.user_id).await.unwrap().unwrap()
    }

    async fn request(f: &Fixture, token: &str, path: &str, body: Option<Value>) -> Resp {
        let api = super::super::routes(f.db.clone(), Default::default(), Default::default(), None)
            .recover(crate::auth::handle_rejection);
        let mut req = warp::test::request()
            .method("POST")
            .path(path)
            .header("cookie", format!("authpad_session={token}"));
        if let Some(body) = body {
            req = req.json(&body);
        }
        req.reply(&api).await
    }

    fn code(response: &Resp) -> String {
        let data: Value = serde_json::from_slice(response.body()).unwrap();
        TOTP::from_url(data["otpauth_url"].as_str().unwrap())
            .unwrap()
            .generate_current()
            .unwrap()
    }

    async fn setup_and_enable(f: &Fixture) {
        let response = request(f, TOKEN, "/2fa/setup", None).await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()["cache-control"], "no-store");
        let enabled = request(
            f,
            TOKEN,
            "/2fa/enable",
            Some(json!({"code":code(&response)})),
        )
        .await;
        assert_eq!(enabled.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn first_mfa_enrollment_active_setup_refusal_and_password_disable() {
        let f = fixture().await;
        let pending = request(&f, TOKEN, "/2fa/setup", None).await;
        assert_eq!(pending.status(), StatusCode::OK);
        assert_eq!(pending.headers()["cache-control"], "no-store");
        let before = current(&f).await;
        assert!(!before.totp_enabled);
        let before_cipher = before.totp_secret_cipher.clone().unwrap();
        // Fill the old session cache before this credential mutation.
        assert!(
            !f.db
                .get_session_user(TOKEN, now_secs())
                .await
                .unwrap()
                .unwrap()
                .totp_enabled
        );
        assert_eq!(
            request(
                &f,
                TOKEN,
                "/2fa/enable",
                Some(json!({"code":code(&pending)}))
            )
            .await
            .status(),
            StatusCode::OK
        );
        let active = current(&f).await;
        assert!(active.totp_enabled);
        assert_eq!(
            active.totp_secret_cipher.as_deref(),
            Some(before_cipher.as_str())
        );
        assert!(
            f.db.get_session_user(TOKEN, now_secs())
                .await
                .unwrap()
                .unwrap()
                .totp_enabled
        );
        let denied = request(&f, TOKEN, "/2fa/setup", None).await;
        assert_eq!(denied.status(), StatusCode::CONFLICT);
        assert!(serde_json::from_slice::<Value>(denied.body())
            .unwrap()
            .get("secret")
            .is_none());
        assert_eq!(
            current(&f).await.totp_secret_cipher,
            Some(before_cipher.clone())
        );
        assert_eq!(
            request(
                &f,
                TOKEN,
                "/2fa/disable",
                Some(json!({"password":"wrong-fixture"}))
            )
            .await
            .status(),
            StatusCode::BAD_REQUEST
        );
        assert!(current(&f).await.totp_enabled);
        assert_eq!(
            request(
                &f,
                TOKEN,
                "/2fa/disable",
                Some(json!({"password":PASSWORD}))
            )
            .await
            .status(),
            StatusCode::OK
        );
        let cleared = current(&f).await;
        assert!(!cleared.totp_enabled && cleared.totp_secret_cipher.is_none());
        assert!(
            !f.db
                .get_session_user(TOKEN, now_secs())
                .await
                .unwrap()
                .unwrap()
                .totp_enabled
        );
        assert_eq!(
            request(&f, TOKEN, "/2fa/setup", None).await.status(),
            StatusCode::OK
        );
    }

    #[tokio::test]
    async fn stale_pending_factor_proof_cannot_enable_a_replacement_or_win_twice() {
        let f = fixture().await;
        let a = request(&f, TOKEN, "/2fa/setup", None).await;
        let stale = current(&f).await;
        assert!(verify_totp(
            &stale.totp_secret().unwrap(),
            &stale.email,
            &code(&a)
        ));
        let b = request(&f, TOKEN, "/2fa/setup", None).await;
        assert_eq!(b.status(), StatusCode::OK);
        let fresh = current(&f).await;
        assert_ne!(stale.totp_secret_cipher, fresh.totp_secret_cipher);
        assert_eq!(
            f.db.enable_totp(&stale, TOKEN).await.unwrap(),
            MfaWrite::Conflict
        );
        assert!(!current(&f).await.totp_enabled);
        assert!(verify_totp(
            &fresh.totp_secret().unwrap(),
            &fresh.email,
            &code(&b)
        ));
        let (one, two) = tokio::join!(
            f.db.enable_totp(&fresh, TOKEN),
            f.db.enable_totp(&fresh, TOKEN)
        );
        let (one, two) = (one.unwrap(), two.unwrap());
        assert!(
            (one == MfaWrite::Applied && two == MfaWrite::Conflict)
                || (one == MfaWrite::Conflict && two == MfaWrite::Applied)
        );
        let active = current(&f).await;
        assert!(active.totp_enabled);
        assert_eq!(active.totp_secret_cipher, fresh.totp_secret_cipher);
        // A legacy/corrupt active record still cannot be silently replaced.
        sqlx::query("UPDATE users SET totp_secret_cipher=NULL WHERE id=?")
            .bind(f.user_id)
            .execute(f.db.write())
            .await
            .unwrap();
        assert_eq!(
            request(&f, TOKEN, "/2fa/setup", None).await.status(),
            StatusCode::CONFLICT
        );
        assert!(current(&f).await.totp_enabled);
    }

    #[tokio::test]
    async fn revoked_or_expired_mfa_session_cannot_mutate_even_with_old_proof() {
        let f = fixture().await;
        let pending = request(&f, TOKEN, "/2fa/setup", None).await;
        let snapshot = current(&f).await;
        let pending_code = code(&pending);
        assert!(verify_totp(
            &snapshot.totp_secret().unwrap(),
            &snapshot.email,
            &pending_code
        ));
        // Simulate a direct revocation while the earlier request is holding a
        // validated user and the ordinary session cache still contains it.
        assert!(f
            .db
            .get_session_user(TOKEN, now_secs())
            .await
            .unwrap()
            .is_some());
        sqlx::query("DELETE FROM session WHERE token_digest=?")
            .bind(crate::auth::session_token_digest(TOKEN))
            .execute(f.db.write())
            .await
            .unwrap();
        assert_eq!(
            f.db.enable_totp(&snapshot, TOKEN).await.unwrap(),
            MfaWrite::Unauthorized
        );
        assert_eq!(
            request(&f, TOKEN, "/2fa/setup", None).await.status(),
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            request(&f, TOKEN, "/2fa/enable", Some(json!({"code":pending_code})))
                .await
                .status(),
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            request(
                &f,
                TOKEN,
                "/2fa/disable",
                Some(json!({"password":PASSWORD}))
            )
            .await
            .status(),
            StatusCode::UNAUTHORIZED
        );
        f.db.create_session("expired-fixture", f.user_id, now_secs() - 1)
            .await
            .unwrap();
        assert_eq!(
            f.db.clear_totp(&snapshot, "expired-fixture").await.unwrap(),
            MfaWrite::Unauthorized
        );
        let untouched = current(&f).await;
        assert!(!untouched.totp_enabled);
        assert_eq!(untouched.totp_secret_cipher, snapshot.totp_secret_cipher);
    }

    #[tokio::test]
    async fn administrative_factor_recovery_requires_current_scoped_session() {
        let f = fixture().await;
        setup_and_enable(&f).await;
        let org = current(&f).await.org_id;
        f.db.create_user_if_absent(
            "fixture-admin",
            "Fixture Admin",
            "fixture-admin-hash",
            "admin",
            org,
        )
        .await
        .unwrap();
        let admin =
            f.db.get_user_by_email("fixture-admin")
                .await
                .unwrap()
                .unwrap();
        f.db.create_session("old-admin-fixture", admin.id, now_secs() + 3600)
            .await
            .unwrap();
        assert!(f
            .db
            .get_session_user("old-admin-fixture", now_secs())
            .await
            .unwrap()
            .is_some());
        sqlx::query("DELETE FROM session WHERE token_digest=?")
            .bind(crate::auth::session_token_digest("old-admin-fixture"))
            .execute(f.db.write())
            .await
            .unwrap();
        let path = format!("/admin/users/{}/2fa/reset", f.user_id);
        assert_eq!(
            request(&f, "old-admin-fixture", &path, None).await.status(),
            StatusCode::UNAUTHORIZED
        );
        assert!(current(&f).await.totp_enabled);
        f.db.create_session("current-admin-fixture", admin.id, now_secs() + 3600)
            .await
            .unwrap();
        assert_eq!(
            request(&f, "current-admin-fixture", &path, None)
                .await
                .status(),
            StatusCode::OK
        );
        let cleared = current(&f).await;
        assert!(!cleared.totp_enabled && cleared.totp_secret_cipher.is_none());
        assert!(f
            .db
            .fresh_session_user(TOKEN, now_secs())
            .await
            .unwrap()
            .is_none());
    }

    #[tokio::test]
    async fn confirmed_old_password_cannot_clear_a_replaced_credential_or_factor() {
        let f = fixture().await;
        setup_and_enable(&f).await;
        let stale = current(&f).await;
        assert!(verify_password(PASSWORD, &stale.password_hash));
        let next_hash = bcrypt::hash("fixture-new-password", 4).unwrap();
        f.db.update_password(f.user_id, &next_hash, Some(TOKEN))
            .await
            .unwrap();
        assert_eq!(
            f.db.clear_totp(&stale, TOKEN).await.unwrap(),
            MfaWrite::Conflict
        );
        let new = current(&f).await;
        assert!(new.totp_enabled);
        assert!(verify_password("fixture-new-password", &new.password_hash));
        assert_eq!(
            f.db.clear_totp(&new, TOKEN).await.unwrap(),
            MfaWrite::Applied
        );
        setup_and_enable(&f).await;
        assert_eq!(
            f.db.clear_totp(&new, TOKEN).await.unwrap(),
            MfaWrite::Conflict
        );
        assert!(current(&f).await.totp_enabled);
        assert_eq!(
            request(
                &f,
                TOKEN,
                "/2fa/disable",
                Some(json!({"password":"fixture-new-password"}))
            )
            .await
            .status(),
            StatusCode::OK
        );
    }
}
