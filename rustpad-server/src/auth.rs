//! Authentication: password hashing, server-side sessions, first-run owner.
//!
//! On first boot the server creates a default owner account (see
//! [`ensure_default_owner`]); after that, accounts are managed from the owner
//! console. There is no public signup. Every data route is gated behind a valid
//! session cookie.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use log::warn;
use rand::RngCore;
use serde::Deserialize;
use serde_json::json;
use totp_rs::{Algorithm, Secret, TOTP};
use warp::{http::StatusCode, reject::Reject, reply::Reply, Filter, Rejection};

use crate::database::{Database, User};

/// Name of the HttpOnly session cookie.
pub(crate) const SESSION_COOKIE: &str = "authpad_session";
/// Session lifetime in seconds (7 days).
const SESSION_MAX_AGE: i64 = 7 * 24 * 3600;
/// The owner is the master key — its sessions live 12h, not 7 days, to shrink
/// the window a stolen cookie is useful.
const ROOT_SESSION_MAX_AGE: i64 = 12 * 3600;
/// Display issuer for newly enrolled authenticators. Existing TOTP codes use
/// the same seeds, algorithm and timing; previously saved labels stay the same.
const TOTP_ISSUER: &str = "Nodarc";

/// Rejection used when a request lacks a valid session.
#[derive(Debug)]
pub struct Unauthorized;
impl Reject for Unauthorized {}

/// Rejection used when an authenticated user lacks permission for an action.
#[derive(Debug)]
pub struct Forbidden;
impl Reject for Forbidden {}

fn now_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("time before epoch")
        .as_secs() as i64
}

/// Hash a plaintext password with bcrypt.
pub fn hash_password(password: &str) -> anyhow::Result<String> {
    Ok(bcrypt::hash(password, bcrypt::DEFAULT_COST)?)
}

/// Constant-ish password check. Returns false on any error (bad hash, etc.).
pub fn verify_password(password: &str, hash: &str) -> bool {
    bcrypt::verify(password, hash).unwrap_or(false)
}

// ----- TOTP (authenticator-app two-factor) -----

fn build_totp(secret_b32: &str, email: &str) -> anyhow::Result<TOTP> {
    let bytes = Secret::Encoded(secret_b32.to_string())
        .to_bytes()
        .map_err(|e| anyhow::anyhow!("bad totp secret: {e:?}"))?;
    TOTP::new(
        Algorithm::SHA1,
        6,
        1, // ±1 step (30s) of drift tolerance
        30,
        bytes,
        Some(TOTP_ISSUER.to_string()),
        email.to_string(),
    )
    .map_err(|e| anyhow::anyhow!("totp init: {e:?}"))
}

/// Generate a fresh secret; return (base32 secret, otpauth:// URL) for enrollment.
pub fn provision_totp(email: &str) -> anyhow::Result<(String, String)> {
    let mut raw = [0u8; 20];
    rand::thread_rng().fill_bytes(&mut raw);
    let secret_b32 = Secret::Raw(raw.to_vec()).to_encoded().to_string();
    let url = build_totp(&secret_b32, email)?.get_url();
    Ok((secret_b32, url))
}

/// Verify a 6-digit code against the stored secret (±1 step for clock drift).
// ponytail: no replay/last-step tracking — a code stays valid for its ~90s
// window. Add a totp_last_step column if that window matters.
pub fn verify_totp(secret_b32: &str, email: &str, code: &str) -> bool {
    build_totp(secret_b32, email)
        .ok()
        .and_then(|t| t.check_current(code.trim()).ok())
        .unwrap_or(false)
}

/// Break-glass: if OWNER_2FA_RESET is set on the host, clear 2FA on all owner
/// accounts at boot so a lost authenticator can't permanently lock out the owner.
pub async fn maybe_break_glass_owner_2fa(db: &Database) {
    if std::env::var("OWNER_2FA_RESET").is_ok() {
        match db.clear_totp_for_roots().await {
            Ok(n) => warn!("OWNER_2FA_RESET set: cleared 2FA on {n} owner account(s)"),
            Err(e) => warn!("OWNER_2FA_RESET: could not clear owner 2FA: {e}"),
        }
    }
}

/// In-memory login brute-force throttle: after `LOGIN_MAX_FAILS` failed attempts
/// from one client key (IP) inside `LOGIN_WINDOW_SECS`, further attempts are
/// rejected with 429 until the window rolls over. A successful login clears the
/// key. ponytail: process-local fixed-window counter — right for a single-instance
/// deploy; swap in a shared store only if this ever runs multi-instance.
const LOGIN_MAX_FAILS: u32 = 15;
const LOGIN_WINDOW_SECS: i64 = 10 * 60;
type Throttle = Arc<Mutex<HashMap<String, (i64, u32)>>>; // key -> (window_start, fails)

fn throttle_blocked(t: &Throttle, key: &str, now: i64) -> bool {
    let m = t.lock().unwrap();
    match m.get(key) {
        Some((start, fails)) => now - start < LOGIN_WINDOW_SECS && *fails >= LOGIN_MAX_FAILS,
        None => false,
    }
}

fn throttle_record_fail(t: &Throttle, key: &str, now: i64) {
    let mut m = t.lock().unwrap();
    if m.len() > 10_000 {
        m.clear(); // crude memory bound against IP-spray; resets all windows
    }
    let e = m.entry(key.to_string()).or_insert((now, 0));
    if now - e.0 >= LOGIN_WINDOW_SECS {
        *e = (now, 0); // window expired → start fresh
    }
    e.1 += 1;
}

fn throttle_reset(t: &Throttle, key: &str) {
    t.lock().unwrap().remove(key);
}

/// Best-effort client IP: first `X-Forwarded-For` hop (set by Caddy) else the
/// socket peer. Used only as a throttle key, not for authorization — note XFF is
/// client-supplied, so configure Caddy's trusted-proxy handling for a hardened
/// value; this remains useful defense-in-depth regardless.
fn client_ip_filter() -> impl Filter<Extract = (String,), Error = Rejection> + Clone {
    warp::header::optional::<String>("x-forwarded-for")
        .and(warp::addr::remote())
        .map(|xff: Option<String>, addr: Option<SocketAddr>| {
            xff.and_then(|h| h.split(',').next().map(|s| s.trim().to_string()))
                .filter(|s| !s.is_empty())
                .or_else(|| addr.map(|a| a.ip().to_string()))
                .unwrap_or_else(|| "unknown".to_string())
        })
}

/// The database and in-process identity cache store only a digest of the
/// opaque, randomly-generated 256-bit cookie. A stolen digest is not itself
/// a bearer token: every presented value is hashed at the lookup boundary.
pub(crate) fn session_token_digest(token: &str) -> String {
    use sha2::{Digest, Sha256};
    format!("{:x}", Sha256::digest(token.as_bytes()))
}

/// Generate a 256-bit random session token, hex-encoded.
fn random_token() -> String {
    let mut bytes = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut bytes);
    bytes.iter().map(|b| format!("{:02x}", b)).collect()
}

/// Set up the owner only on an empty database. Existing installations need
/// neither bootstrap setting and never have their credentials replaced.
pub async fn ensure_default_owner(
    db: &Database,
    username: Option<&str>,
    password: Option<&str>,
) -> anyhow::Result<()> {
    if db.count_users().await? != 0 {
        return Ok(());
    }
    let password = password.filter(|p| {
        !p.trim().is_empty() && p.chars().count() >= 12 && p.len() <= 72 && !p.contains('\0')
    }).ok_or_else(|| anyhow::anyhow!(
        "set ADMIN_PASSWORD for first startup (at least 12 characters, at most 72 UTF-8 bytes)"
    ))?;
    let username = username.map(str::trim).filter(|s| !s.is_empty())
        .unwrap_or("admin").to_lowercase();
    let hash = hash_password(password)?;
    // One SQLite statement checks emptiness at the write, too: two processes
    // starting against the same volume cannot create two first owners.
    let inserted = sqlx::query(
        "INSERT INTO users (email, name, password_hash, role, org_id) \
         SELECT $1, 'Owner', $2, 'root', NULL WHERE NOT EXISTS (SELECT 1 FROM users)",
    )
    .bind(username)
    .bind(hash)
    .execute(db.write())
    .await?;
    if inserted.rows_affected() == 1 {
        log::info!("first-run owner initialized");
    }
    Ok(())
}

#[derive(Deserialize)]
struct LoginReq {
    email: String,
    password: String,
    /// 6-digit TOTP code, present only on the second step of a 2FA login.
    #[serde(default)]
    code: Option<String>,
}

/// A warp filter that requires a valid session and extracts the [`User`].
///
/// Rejects with [`Unauthorized`] when the cookie is missing, unknown, or expired.
pub fn with_auth(db: Database) -> impl Filter<Extract = (User,), Error = Rejection> + Clone {
    warp::cookie::optional(SESSION_COOKIE)
        .and(warp::any().map(move || db.clone()))
        .and_then(|token: Option<String>, db: Database| async move {
            let token = token.ok_or_else(|| warp::reject::custom(Unauthorized))?;
            match db.get_session_user(&token, now_secs()).await {
                Ok(Some(user)) => Ok(user),
                // An expired or forged session is a denial. A database that
                // could not be read is not: there is one pooled connection, so
                // a housekeeping pass can make an ordinary, still-valid session
                // look invalid, and the browser throws it away and asks the user
                // to sign in again for no reason they can see.
                Ok(None) => Err(warp::reject::custom(Unauthorized)),
                Err(err) => Err(warp::reject::custom(DatabaseBusy(err))),
            }
        })
}

// A long-lived editor is authenticated by its exact original cookie, not
// merely the numeric ID of the account that used it. The interval bounds
// ordinary revocation, while a timeout prevents an unavailable DB from
// leaving a connection authorized indefinitely. Neither destroys a document
// nor signs out other sessions.
const SOCKET_SESSION_RECHECK: Duration = Duration::from_secs(5);
const SOCKET_SESSION_QUERY_TIMEOUT: Duration = Duration::from_secs(5);

pub(crate) struct SocketSession {
    db: Database,
    // Never log, serialize, or include this bearer credential in a response.
    token: String,
    user_id: i64,
    org_id: Option<i64>,
    role: String,
    expires_at: i64,
}

impl SocketSession {
    pub(crate) async fn is_active(&self) -> bool {
        let remaining = self.expires_at.saturating_sub(now_secs());
        if remaining <= 0 { return false; }
        let limit = SOCKET_SESSION_QUERY_TIMEOUT.min(Duration::from_secs(remaining as u64));
        matches!(
            tokio::time::timeout(limit, self.db.fresh_live_session(&self.token)).await,
            Ok(Ok(Some((user, _))))
                if now_secs() < self.expires_at && user.id == self.user_id
                    && user.org_id == self.org_id && user.role == self.role
        )
    }

    pub(crate) async fn wait_until_invalid(&self) {
        loop {
            let remaining = self.expires_at.saturating_sub(now_secs());
            if remaining <= 0 { return; }
            tokio::time::sleep(SOCKET_SESSION_RECHECK.min(Duration::from_secs(remaining as u64))).await;
            if !self.is_active().await { return; }
        }
    }
}

/// Fresh authorization for collaborative document/board handshakes and reads.
/// The caller takes the workspace access gate before this filter runs, so it
/// cannot use a cookie that was revoked while it waited to enter.
pub(crate) fn with_socket_session(db: Database) -> impl Filter<Extract = ((User, SocketSession),), Error = Rejection> + Clone {
    warp::cookie::optional(SESSION_COOKIE)
        .and(warp::any().map(move || db.clone()))
        .and_then(|token: Option<String>, db: Database| async move {
            let token = token.ok_or_else(|| warp::reject::custom(Unauthorized))?;
            match db.fresh_live_session(&token).await {
                Ok(Some((user, expires_at))) => {
                    let lease = SocketSession {
                        db, token, user_id: user.id, org_id: user.org_id,
                        role: user.role.clone(), expires_at,
                    };
                    Ok((user, lease))
                }
                Ok(None) => Err(warp::reject::custom(Unauthorized)),
                Err(err) => Err(warp::reject::custom(DatabaseBusy(err))),
            }
        })
}

/// Public auth routes: `POST /api/login`, `POST /api/logout`, `GET /api/me`.
pub fn routes(db: Database) -> impl Filter<Extract = (impl Reply,), Error = Rejection> + Clone {
    let auth_db = db.clone();
    let db_filter = warp::any().map(move || db.clone());

    let throttle: Throttle = Arc::new(Mutex::new(HashMap::new()));
    let throttle_filter = warp::any().map(move || throttle.clone());

    let login = warp::path!("login")
        .and(warp::post())
        .and(warp::body::json())
        .and(db_filter.clone())
        .and(throttle_filter)
        .and(client_ip_filter())
        .and_then(login_handler);

    let logout = warp::path!("logout")
        .and(warp::post())
        .and(warp::cookie::optional(SESSION_COOKIE))
        .and(db_filter.clone())
        .and_then(logout_handler);

    let me = warp::path!("me")
        .and(warp::get())
        .and(with_auth(auth_db))
        .and_then(me_handler);

    // Public: the server's ECDH public key for app-layer payload encryption.
    let crypto_pubkey = warp::path!("crypto" / "pubkey")
        .and(warp::get())
        .and_then(crypto_pubkey_handler);

    login.or(logout).or(me).or(crypto_pubkey)
}

async fn crypto_pubkey_handler() -> Result<impl Reply, Rejection> {
    Ok(warp::reply::json(
        &json!({ "pubkey": crate::crypto::keys().public_b64() }),
    ))
}

async fn login_handler(
    body: LoginReq,
    db: Database,
    throttle: Throttle,
    ip: String,
) -> Result<impl Reply, Rejection> {
    let now = now_secs();
    // Brute-force guard: too many recent failures from this IP → 429 before we
    // even hash, so a spray can't burn CPU or grind through passwords.
    if throttle_blocked(&throttle, &ip, now) {
        let reply = warp::reply::json(&json!({ "error": "too many attempts; try again later" }));
        return Ok(warp::reply::with_status(reply, StatusCode::TOO_MANY_REQUESTS).into_response());
    }

    // Email is case-insensitive and trimmed (stored lowercase).
    let email = body.email.trim().to_lowercase();
    // A failed lookup is not an unknown account. There is one pooled connection,
    // so a timeout here means housekeeping is holding it (see the maintenance
    // loop); reporting that as a bad password would tell someone with the right
    // credentials that they are wrong, and — worse — charge the attempt against
    // the IP's failure count, so a long enough VACUUM can lock a whole shared
    // address out behind the brute-force guard even after the database recovers.
    let user = match db.get_user_by_email(&email).await {
        Ok(user) => user,
        Err(_) => {
            warn!("login: account lookup unavailable");
            let reply = warp::reply::json(&json!({
                "error": "database busy",
                "detail": "the account could not be read right now; try again shortly",
            }));
            return Ok(
                warp::reply::with_status(reply, StatusCode::SERVICE_UNAVAILABLE).into_response(),
            );
        }
    };
    let authed = match &user {
        Some(u) => verify_password(&body.password, &u.password_hash),
        // Spend a real bcrypt on unknown emails so timing doesn't leak which
        // emails exist.
        None => {
            let _ = hash_password(&body.password);
            false
        }
    };
    if !authed {
        throttle_record_fail(&throttle, &ip, now);
        let reply = warp::reply::json(&json!({ "error": "invalid credentials" }));
        return Ok(warp::reply::with_status(reply, StatusCode::UNAUTHORIZED).into_response());
    }
    let user = user.expect("authed implies user present");

    // Second factor. Password was correct; now require the authenticator code
    // if this account has 2FA on.
    if user.totp_enabled {
        match body.code.as_deref().map(str::trim) {
            Some(code) if !code.is_empty() => {
                let ok = user
                    .totp_secret()
                    .map(|s| verify_totp(&s, &user.email, code))
                    .unwrap_or(false);
                if !ok {
                    throttle_record_fail(&throttle, &ip, now);
                    let reply = warp::reply::json(&json!({ "error": "invalid code" }));
                    return Ok(
                        warp::reply::with_status(reply, StatusCode::UNAUTHORIZED).into_response()
                    );
                }
            }
            // Correct password, but we still need the code — no session issued yet.
            _ => {
                let reply = warp::reply::json(&json!({ "mfa_required": true }));
                return Ok(warp::reply::with_status(reply, StatusCode::OK).into_response());
            }
        }
    }

    Ok(finish_verified_login(&db, user, &throttle, &ip).await)
}

// Called only after the password and any required second factor have been
// verified against `user`. Recheck that credential snapshot atomically when
// inserting a session, after (not during) the expensive password work.
async fn finish_verified_login(
    db: &Database,
    user: User,
    throttle: &Throttle,
    ip: &str,
) -> warp::reply::Response {
    let _ = db.purge_expired_sessions(now_secs()).await; // housekeeping
    let max_age = if user.role == "root" {
        ROOT_SESSION_MAX_AGE
    } else {
        SESSION_MAX_AGE
    };
    let token = random_token();
    match db.create_login_session_if_current(&token, &user, max_age).await {
        Ok(true) => {}
        Ok(false) => {
            // The password/code was valid for an earlier snapshot, not
            // necessarily for this account now. Do not clear or charge the
            // failure throttle, expose which field changed, or give a cookie.
            let reply = warp::reply::json(&json!({"error":"sign-in could not be completed; please try again"}));
            return warp::reply::with_status(reply, StatusCode::UNAUTHORIZED).into_response();
        }
        Err(_) => {
            // No confirmed insertion: this is a storage error, not a bad
            // credential. Never log the token, account name or SQL values.
            warn!("login: could not confirm session creation");
            let reply = warp::reply::json(&json!({"error":"could not confirm sign-in; please try again"}));
            return warp::reply::with_status(reply, StatusCode::SERVICE_UNAVAILABLE).into_response();
        }
    }
    throttle_reset(throttle, ip); // clean login clears the IP's failure count
    let _ = db
        .audit(user.org_id, Some(user.id), "login", None, now_secs())
        .await;
    // Set COOKIE_SECURE=1 when serving over HTTPS (i.e. any real deployment).
    let secure = if std::env::var("COOKIE_SECURE").is_ok() {
        "; Secure"
    } else {
        ""
    };
    let cookie = format!(
        "{SESSION_COOKIE}={token}; HttpOnly; SameSite=Strict; Path=/; Max-Age={max_age}{secure}"
    );
    let reply =
        warp::reply::json(&json!({ "email": user.email, "name": user.name, "role": user.role }));
    warp::reply::with_header(reply, "set-cookie", cookie).into_response()
}

async fn logout_handler(token: Option<String>, db: Database) -> Result<impl Reply, Rejection> {
    if let Some(t) = token {
        if db.delete_session(&t).await.is_err() {
            // A storage failure is not a confirmed logout. Keep the cookie
            // so the client can retry rather than falsely claiming revocation.
            warn!("logout could not confirm session revocation");
            return Ok(warp::reply::with_status(
                warp::reply::json(&json!({"error":"could not confirm sign-out; please retry"})),
                StatusCode::SERVICE_UNAVAILABLE,
            ).into_response());
        }
    }
    let secure = if std::env::var("COOKIE_SECURE").is_ok() { "; Secure" } else { "" };
    let cleared = format!("{SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0{secure}");
    let reply = warp::reply::json(&json!({ "ok": true }));
    Ok(warp::reply::with_header(reply, "set-cookie", cleared).into_response())
}

async fn me_handler(user: User) -> Result<impl Reply, Rejection> {
    Ok(warp::reply::json(&json!({
        "email": user.email,
        "name": user.name,
        "role": user.role,
        "mfa": user.totp_enabled,
    })))
}

/// Convert [`Unauthorized`]/[`Forbidden`] rejections into JSON error responses.
/// The request could not be answered because the storage connection was held
/// by another operation. Distinct from `Forbidden` and `Unauthorized`: an
/// unreadable database is not evidence that a user lacks access, or that their
/// session is invalid.
#[derive(Debug)]
pub struct DatabaseBusy(pub anyhow::Error);

impl warp::reject::Reject for DatabaseBusy {}

/// Turn a rejection into the response the client sees: each rejection this
/// crate raises has its own status and message, so storage trouble never shares
/// a reply with a denial of access.
pub async fn handle_rejection(err: Rejection) -> Result<impl Reply, Rejection> {
    if err.find::<Unauthorized>().is_some() {
        let reply = warp::reply::json(&json!({ "error": "unauthorized" }));
        return Ok(warp::reply::with_status(reply, StatusCode::UNAUTHORIZED));
    }
    if err.find::<Forbidden>().is_some() {
        let reply = warp::reply::json(&json!({ "error": "forbidden" }));
        return Ok(warp::reply::with_status(reply, StatusCode::FORBIDDEN));
    }
    if let Some(busy) = err.find::<DatabaseBusy>() {
        warn!(
            "request refused: the database connection is busy: {}",
            busy.0
        );
        let reply = warp::reply::json(&json!({
            "error": "database busy",
            "detail": "the storage connection is held by another operation; try again shortly",
        }));
        return Ok(warp::reply::with_status(reply, StatusCode::SERVICE_UNAVAILABLE));
    }
    Err(err)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn owner_bootstrap_requires_an_explicit_secret_and_preserves_existing_users() {
        let db = Database::new("sqlite::memory:").await.unwrap();
        let oversized = "界".repeat(25);
        for invalid in [None, Some(""), Some("            "), Some("short"), Some(oversized.as_str())] {
            assert!(ensure_default_owner(&db, None, invalid).await.is_err());
        }
        assert_eq!(db.count_users().await.unwrap(), 0);

        let secret = random_token();
        ensure_default_owner(&db, Some(" First "), Some(&secret)).await.unwrap();
        let before = db.get_user_by_email("first").await.unwrap().unwrap();
        assert_eq!(before.role, "root");
        let started = now_secs();
        let res = warp::test::request().method("POST").path("/login")
            .json(&json!({ "email": "first", "password": secret }))
            .reply(&routes(db.clone())).await;
        assert_eq!(res.status(), StatusCode::OK);
        assert_login_lifetime(&db, &res, ROOT_SESSION_MAX_AGE, started).await;

        ensure_default_owner(&db, None, None).await.unwrap();
        ensure_default_owner(&db, Some("second"), Some(&random_token())).await.unwrap();
        assert_eq!(db.count_users().await.unwrap(), 1);
        let after = db.get_user_by_email("first").await.unwrap().unwrap();
        assert_eq!(before.password_hash, after.password_hash);
    }

    async fn assert_login_lifetime(
        db: &Database,
        response: &warp::http::Response<bytes::Bytes>,
        max_age: i64,
        started: i64,
    ) -> String {
        let cookie = response.headers()["set-cookie"].to_str().unwrap();
        assert!(cookie.contains(format!("Max-Age={max_age}").as_str()));
        assert!(cookie.contains("HttpOnly") && cookie.contains("SameSite=Strict"));
        let token = cookie.split(';').next().unwrap().strip_prefix("authpad_session=").unwrap();
        assert_eq!(token.len(), 64);
        assert!(token.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()));
        let expiry: i64 = sqlx::query_scalar("SELECT expires_at FROM session WHERE token_digest=?")
            .bind(session_token_digest(token)).fetch_one(db.read_only()).await.unwrap();
        assert!(expiry >= started + max_age && expiry <= now_secs() + max_age);
        token.to_owned()
    }

    #[tokio::test]
    async fn stored_session_digest_is_not_a_bearer_and_logout_is_scoped() {
        let db = Database::new("sqlite::memory:").await.unwrap();
        db.create_user_if_absent("fixture-owner", "Owner", "test-hash", "root", None)
            .await.unwrap();
        let owner = db.get_user_by_email("fixture-owner").await.unwrap().unwrap();
        let cookie = random_token();
        let other = random_token();
        db.create_session(&cookie, owner.id, now_secs() + 3600).await.unwrap();
        db.create_session(&other, owner.id, now_secs() + 3600).await.unwrap();
        let stored: String = sqlx::query_scalar("SELECT token_digest FROM session WHERE token_digest=?")
            .bind(session_token_digest(&cookie)).fetch_one(db.read_only()).await.unwrap();
        assert_ne!(stored, cookie);
        let raw: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM session WHERE token_digest=?")
            .bind(&cookie).fetch_one(db.read_only()).await.unwrap();
        assert_eq!(raw, 0);
        let api = routes(db.clone()).recover(handle_rejection);
        let request = |value: &str| warp::test::request().path("/me")
            .header("cookie", format!("{SESSION_COOKIE}={value}"));
        assert_eq!(request(&cookie).reply(&api).await.status(), StatusCode::OK);
        assert_eq!(request(&stored).reply(&api).await.status(), StatusCode::UNAUTHORIZED);
        assert!(db.fresh_live_session(&stored).await.unwrap().is_none());
        assert_eq!(warp::test::request().method("POST").path("/logout")
            .header("cookie", format!("{SESSION_COOKIE}={stored}")).reply(&api).await.status(), StatusCode::OK);
        assert_eq!(request(&cookie).reply(&api).await.status(), StatusCode::OK);
        assert_eq!(warp::test::request().method("POST").path("/logout")
            .header("cookie", format!("{SESSION_COOKIE}={cookie}")).reply(&api).await.status(), StatusCode::OK);
        assert_eq!(request(&cookie).reply(&api).await.status(), StatusCode::UNAUTHORIZED);
        assert_eq!(request(&other).reply(&api).await.status(), StatusCode::OK);
        let remaining: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM session")
            .fetch_one(db.read_only()).await.unwrap();
        assert_eq!(remaining, 1);
    }

    #[tokio::test]
    async fn stale_login_completion_and_storage_failure_are_not_bad_credentials() {
        let db = Database::new("sqlite::memory:").await.unwrap();
        db.create_user_if_absent("fixture-owner", "Owner", "verified-hash", "root", None)
            .await.unwrap();
        let verified = db.get_user_by_email("fixture-owner").await.unwrap().unwrap();
        // This deliberately exercises the production completion seam after the
        // earlier verifier has obtained its snapshot. No actual password or
        // external account is involved in the interleaving.
        db.update_password(verified.id, "replacement-hash", None).await.unwrap();
        let throttle: Throttle = Arc::new(Mutex::new(HashMap::new()));
        let now = now_secs();
        throttle_record_fail(&throttle, "fixture-ip", now);
        let stale = finish_verified_login(&db, verified, &throttle, "fixture-ip").await;
        assert_eq!(stale.status(), StatusCode::UNAUTHORIZED);
        assert!(!stale.headers().contains_key("set-cookie"));
        assert_eq!(throttle.lock().unwrap().get("fixture-ip"), Some(&(now, 1)));

        let verified = db.get_user_by_email("fixture-owner").await.unwrap().unwrap();
        sqlx::query("CREATE TRIGGER fixture_fail_login BEFORE INSERT ON session BEGIN SELECT RAISE(ABORT, 'fixture failure'); END")
            .execute(db.write()).await.unwrap();
        let failed = finish_verified_login(&db, verified, &throttle, "fixture-ip").await;
        assert_eq!(failed.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert!(!failed.headers().contains_key("set-cookie"));
        assert_eq!(throttle.lock().unwrap().get("fixture-ip"), Some(&(now, 1)));
        let sessions: i64 = sqlx::query_scalar("SELECT count(*) FROM session")
            .fetch_one(db.read_only()).await.unwrap();
        let audits: i64 = sqlx::query_scalar("SELECT count(*) FROM audit WHERE action='login'")
            .fetch_one(db.read_only()).await.unwrap();
        assert_eq!((sessions, audits), (0, 0));

        sqlx::query("DROP TRIGGER fixture_fail_login").execute(db.write()).await.unwrap();
        let verified = db.get_user_by_email("fixture-owner").await.unwrap().unwrap();
        let success = finish_verified_login(&db, verified, &throttle, "fixture-ip").await;
        assert_eq!(success.status(), StatusCode::OK);
        assert!(success.headers().contains_key("set-cookie"));
        assert!(!throttle.lock().unwrap().contains_key("fixture-ip"));
    }

    #[tokio::test]
    async fn member_login_keeps_mfa_and_cookie_lifetime_and_reports_insert_failure() {
        let db = Database::new("sqlite::memory:").await.unwrap();
        let org = db.create_org("Example", "example", 1).await.unwrap();
        let password = random_token();
        let hash = hash_password(&password).unwrap();
        db.create_user_if_absent("fixture-member", "Member", &hash, "user", Some(org.id))
            .await.unwrap();
        let api = routes(db.clone()).recover(handle_rejection);
        let started = now_secs();
        let login = warp::test::request().method("POST").path("/login")
            .json(&json!({"email":"fixture-member","password":&password})).reply(&api).await;
        assert_eq!(login.status(), StatusCode::OK);
        let token = assert_login_lifetime(&db, &login, SESSION_MAX_AGE, started).await;
        let member = db.get_user_by_email("fixture-member").await.unwrap().unwrap();
        let (seed, _) = provision_totp(&member.email).unwrap();
        assert_eq!(db.set_totp_pending(&member, &token, &seed).await.unwrap(), crate::database::MfaWrite::Applied);
        let pending = db.get_user_by_email("fixture-member").await.unwrap().unwrap();
        assert_eq!(db.enable_totp(&pending, &token).await.unwrap(), crate::database::MfaWrite::Applied);

        let challenge = warp::test::request().method("POST").path("/login")
            .json(&json!({"email":"fixture-member","password":&password})).reply(&api).await;
        assert_eq!(challenge.status(), StatusCode::OK);
        assert!(!challenge.headers().contains_key("set-cookie"));
        assert_eq!(serde_json::from_slice::<serde_json::Value>(challenge.body()).unwrap()["mfa_required"], true);
        let count: i64 = sqlx::query_scalar("SELECT count(*) FROM session")
            .fetch_one(db.read_only()).await.unwrap();
        assert_eq!(count, 1);

        let started = now_secs();
        let code = build_totp(&seed, "fixture-member").unwrap().generate_current().unwrap();
        let second = warp::test::request().method("POST").path("/login")
            .json(&json!({"email":"fixture-member","password":&password,"code":code})).reply(&api).await;
        assert_eq!(second.status(), StatusCode::OK);
        assert_login_lifetime(&db, &second, SESSION_MAX_AGE, started).await;

        // Force the actual login endpoint's final SQL write to fail only
        // after correct password/factor verification. No cookie or new row.
        sqlx::query("CREATE TRIGGER fixture_fail_insert BEFORE INSERT ON session BEGIN SELECT RAISE(ABORT, 'fixture storage failure'); END")
            .execute(db.write()).await.unwrap();
        let code = build_totp(&seed, "fixture-member").unwrap().generate_current().unwrap();
        let failed = warp::test::request().method("POST").path("/login")
            .json(&json!({"email":"fixture-member","password":&password,"code":code})).reply(&api).await;
        assert_eq!(failed.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert!(!failed.headers().contains_key("set-cookie"));
        let body = String::from_utf8_lossy(failed.body());
        assert!(!body.contains("fixture storage failure") && !body.contains(password.as_str()) && !body.contains(seed.as_str()));
        let sessions: i64 = sqlx::query_scalar("SELECT count(*) FROM session")
            .fetch_one(db.read_only()).await.unwrap();
        let audits: i64 = sqlx::query_scalar("SELECT count(*) FROM audit WHERE action='login'")
            .fetch_one(db.read_only()).await.unwrap();
        assert_eq!((sessions, audits), (2, 2));
    }

    #[tokio::test]
    async fn logout_is_only_acknowledged_after_session_revocation() {
        let db = Database::new("sqlite::memory:").await.unwrap();
        db.create_user_if_absent("fixture-owner", "Owner", "test-hash", "root", None)
            .await.unwrap();
        let owner = db.get_user_by_email("fixture-owner").await.unwrap().unwrap();
        let token = random_token();
        let other_token = random_token();
        db.create_session(&token, owner.id, now_secs() + 3600).await.unwrap();
        db.create_session(&other_token, owner.id, now_secs() + 3600).await.unwrap();
        let cookie = format!("{SESSION_COOKIE}={token}");
        let api = routes(db.clone()).recover(handle_rejection);
        assert_eq!(warp::test::request().path("/me").header("cookie", &cookie)
            .reply(&api).await.status(), StatusCode::OK);

        // Deterministic storage write failure without a long busy wait.
        sqlx::query("CREATE TRIGGER fixture_fail_logout BEFORE DELETE ON session BEGIN SELECT RAISE(ABORT, 'fixture failure'); END")
            .execute(db.write()).await.unwrap();
        let failed = warp::test::request().method("POST").path("/logout")
            .header("cookie", &cookie).reply(&api).await;
        assert_eq!(failed.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert!(!failed.headers().contains_key("set-cookie"));
        let body = String::from_utf8_lossy(failed.body());
        assert!(!body.contains(token.as_str()));
        assert!(!body.contains("fixture failure"));
        assert_eq!(warp::test::request().path("/me").header("cookie", &cookie)
            .reply(&api).await.status(), StatusCode::OK);

        sqlx::query("DROP TRIGGER fixture_fail_logout").execute(db.write()).await.unwrap();
        let done = warp::test::request().method("POST").path("/logout")
            .header("cookie", &cookie).reply(&api).await;
        assert_eq!(done.status(), StatusCode::OK);
        assert!(done.headers()["set-cookie"].to_str().unwrap().contains("Max-Age=0"));
        assert_eq!(warp::test::request().path("/me").header("cookie", &cookie)
            .reply(&api).await.status(), StatusCode::UNAUTHORIZED);
        assert_eq!(warp::test::request().path("/me")
            .header("cookie", format!("{SESSION_COOKIE}={other_token}"))
            .reply(&api).await.status(), StatusCode::OK);
        let repeated = warp::test::request().method("POST").path("/logout")
            .header("cookie", &cookie).reply(&api).await;
        assert_eq!(repeated.status(), StatusCode::OK);
    }

    #[test]
    fn renamed_totp_enrollment_preserves_existing_codes() {
        let (secret, url) = provision_totp("fixture-member").unwrap();
        assert!(url.contains("issuer=Nodarc"));
        let bytes = Secret::Encoded(secret.clone()).to_bytes().unwrap();
        let previous = TOTP::new(
            Algorithm::SHA1, 6, 1, 30, bytes,
            Some("Cortex".to_string()), "fixture-member".to_string(),
        ).unwrap();
        let code = previous.generate_current().unwrap();
        assert!(verify_totp(&secret, "fixture-member", &code));
    }

    #[test]
    fn password_roundtrip() {
        let hash = hash_password("correct horse battery staple").unwrap();
        assert!(verify_password("correct horse battery staple", &hash));
        assert!(!verify_password("wrong password", &hash));
        // A malformed hash must never verify as true.
        assert!(!verify_password("anything", "not-a-real-hash"));
    }

    #[test]
    fn tokens_are_unique_and_long() {
        let a = random_token();
        let b = random_token();
        assert_eq!(a.len(), 64);
        assert_ne!(a, b);
    }
}
