//! Closed-by-default ordinary-member onboarding. Only an existing scoped
//! manager may issue a one-time capability for one chosen username and org.
//! No public signup, group membership grants, elevated role or auto-login.
use anyhow::Result;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use sqlx::SqliteConnection;
use std::convert::Infallible;
use std::sync::OnceLock;
use tokio::sync::Semaphore;
use warp::{http::StatusCode, reply::Response, Filter, Rejection, Reply};

use crate::{auth::SESSION_COOKIE, database::Database};

const TTL: i64 = 24 * 60 * 60;
const MAX_ORG_PENDING: i64 = 100;
const MAX_INSTANCE_PENDING: i64 = 1000;
const MAX_BODY: u64 = 4096;
const CLOCK: &str = "CAST(strftime('%s','now') AS INTEGER)";
// Hold a slot through bcrypt even if the HTTP caller disappears. Uninvited
// callers cannot queue expensive password hashing on a small self-hosted box.
static REDEEM_SLOTS: Semaphore = Semaphore::const_new(2);

fn random_hex() -> String {
    let mut bytes = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut bytes);
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}
fn boot_id() -> &'static str {
    static BOOT: OnceLock<String> = OnceLock::new();
    BOOT.get_or_init(random_hex)
}
fn valid_hex(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
fn token_digest(token: &str) -> Option<String> {
    valid_hex(token).then(|| format!("{:x}", Sha256::digest(token.as_bytes())))
}
fn normalized_username(value: &str) -> Option<String> {
    let normalized = value.trim().to_lowercase();
    (!normalized.is_empty()
        && normalized.len() <= 120
        && !normalized
            .chars()
            .any(|c| c.is_whitespace() || c.is_control()))
    .then_some(normalized)
}
fn display_name(value: &str) -> Option<&str> {
    let name = value.trim();
    (!name.is_empty() && name.len() <= 80 && !name.chars().any(char::is_control)).then_some(name)
}
fn valid_password(value: &str) -> bool {
    !value.trim().is_empty()
        && value.chars().count() >= 12
        && value.len() <= 72
        && !value.contains('\0')
}

fn reply(status: StatusCode, value: Value) -> Response {
    let mut response = warp::reply::with_status(warp::reply::json(&value), status).into_response();
    response.headers_mut().insert(
        "cache-control",
        warp::http::HeaderValue::from_static("no-store"),
    );
    response
}
fn err(status: StatusCode, message: &str) -> Response {
    reply(status, json!({ "error": message }))
}
fn gone() -> Response {
    err(
        StatusCode::GONE,
        "invitation unavailable; ask your administrator",
    )
}
fn busy() -> Response {
    err(StatusCode::SERVICE_UNAVAILABLE, "invitation operation could not be completed; check whether your account exists before trying again")
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
enum Manage {
    Issue { org_id: i64, username: String },
    List { org_id: i64 },
    Revoke { org_id: i64, id: String },
}
impl Manage {
    fn org(&self) -> i64 {
        match self {
            Self::Issue { org_id, .. } | Self::List { org_id } | Self::Revoke { org_id, .. } => {
                *org_id
            }
        }
    }
}
#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
enum Accept {
    Preview {
        token: String,
    },
    Redeem {
        token: String,
        name: String,
        password: String,
    },
}
#[derive(sqlx::FromRow)]
struct Actor {
    id: i64,
    role: String,
    org_id: Option<i64>,
}
#[derive(sqlx::FromRow, Serialize)]
struct Listed {
    id: String,
    username: String,
    created_at: i64,
    expires_at: i64,
}
#[derive(sqlx::FromRow)]
struct Invitation {
    id: String,
    org_id: i64,
    username: String,
    org_name: String,
    expires_at: i64,
}

/// Exact cookie and current role in the same SQLite transaction, not cached
/// authentication. The access gate excludes other application scope changes.
async fn current_actor(conn: &mut SqliteConnection, cookie: &str) -> Result<Option<Actor>> {
    Ok(sqlx::query_as::<_, Actor>(&format!("SELECT u.id,u.role,u.org_id FROM session s JOIN users u ON u.id=s.user_id WHERE s.token_digest=? AND s.expires_at>{CLOCK}"))
        .bind(crate::auth::session_token_digest(cookie)).fetch_optional(conn).await?)
}
fn may_manage(actor: &Actor, org: i64) -> bool {
    actor.role == "root" || (actor.role == "admin" && actor.org_id == Some(org))
}
async fn clock(conn: &mut SqliteConnection) -> Result<i64> {
    Ok(sqlx::query_scalar(&format!("SELECT {CLOCK}"))
        .fetch_one(conn)
        .await?)
}
async fn seat_available(conn: &mut SqliteConnection, org: i64, limit: i64) -> Result<bool> {
    let seats: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM users WHERE org_id=? AND role!='root'")
            .bind(org)
            .fetch_one(conn)
            .await?;
    Ok(seats < limit)
}
async fn active(conn: &mut SqliteConnection, digest: &str) -> Result<Option<Invitation>> {
    Ok(sqlx::query_as::<_, Invitation>(&format!(
        "SELECT i.id,i.org_id,i.username,i.expires_at,o.name AS org_name \
        FROM org_invitation i JOIN users u ON u.id=i.issued_by JOIN org o ON o.id=i.org_id \
        WHERE i.token_hash=? AND i.boot_id=? AND i.expires_at>{CLOCK} AND u.role=i.issuer_role \
        AND (u.role='root' OR (u.role='admin' AND u.org_id=i.org_id))"
    ))
    .bind(digest)
    .bind(boot_id())
    .fetch_optional(conn)
    .await?)
}
// Honor the installed audit toggle, but when enabled make audit/issuance or
// consumption atomic. No username/password/token/hash is written to audit.
async fn audit(
    conn: &mut SqliteConnection,
    org: i64,
    actor: i64,
    action: &str,
    id: &str,
    now: i64,
) -> Result<()> {
    sqlx::query("INSERT INTO audit (org_id,user_id,action,detail,created_at) \
        SELECT ?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM app_setting WHERE key='audit_enabled' AND value='0')")
        .bind(org).bind(actor).bind(action).bind(id).bind(now).execute(conn).await?;
    Ok(())
}

async fn manage_inner(db: &Database, cookie: Option<String>, action: Manage) -> Result<Response> {
    let Some(cookie) = cookie.filter(|s| valid_hex(s)) else {
        return Ok(err(StatusCode::UNAUTHORIZED, "unauthorized"));
    };
    let org = action.org();
    let _gate = crate::access_gate().write().await;
    let mut tx = db.write().begin().await?;
    let Some(actor) = current_actor(&mut tx, &cookie).await? else {
        return Ok(err(StatusCode::UNAUTHORIZED, "unauthorized"));
    };
    if !may_manage(&actor, org) {
        return Ok(err(StatusCode::FORBIDDEN, "forbidden"));
    }
    let exists: i64 = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM org WHERE id=?)")
        .bind(org)
        .fetch_one(&mut tx)
        .await?;
    if exists == 0 {
        return Ok(err(StatusCode::FORBIDDEN, "forbidden"));
    }
    let now = clock(&mut tx).await?;
    // Expired or prior-boot rows can never redeem, and reclaiming them before
    // issuing lets managers re-use a username without an old link reviving.
    match action {
        Manage::Issue { username, .. } => {
            sqlx::query("DELETE FROM org_invitation WHERE expires_at<=? OR boot_id!=?")
                .bind(now)
                .bind(boot_id())
                .execute(&mut tx)
                .await?;
            let Some(username) = normalized_username(&username) else {
                return Ok(err(StatusCode::BAD_REQUEST, "invalid username"));
            };
            let used: i64 = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM users WHERE email=?)")
                .bind(&username)
                .fetch_one(&mut tx)
                .await?;
            if !seat_available(&mut tx, org, crate::licence::plan_for(org, now).seats()).await? {
                return Ok(err(
                    StatusCode::FORBIDDEN,
                    "organization seat limit reached",
                ));
            }
            if used != 0 {
                return Ok(err(StatusCode::CONFLICT, "username unavailable"));
            }
            let org_pending: i64 =
                sqlx::query_scalar("SELECT COUNT(*) FROM org_invitation WHERE org_id=?")
                    .bind(org)
                    .fetch_one(&mut tx)
                    .await?;
            let all_pending: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM org_invitation")
                .fetch_one(&mut tx)
                .await?;
            if org_pending >= MAX_ORG_PENDING || all_pending >= MAX_INSTANCE_PENDING {
                return Ok(err(
                    StatusCode::CONFLICT,
                    "pending invitation limit reached",
                ));
            }
            let token = random_hex();
            let mut id = random_hex();
            while id == token {
                id = random_hex();
            }
            let hash = token_digest(&token).expect("generated token is valid");
            let expires = now + TTL;
            let inserted = sqlx::query("INSERT INTO org_invitation(id,token_hash,boot_id,org_id,issued_by,issuer_role,username,created_at,expires_at) \
                VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING")
                .bind(&id).bind(hash).bind(boot_id()).bind(org).bind(actor.id).bind(&actor.role).bind(&username).bind(now).bind(expires)
                .execute(&mut tx).await?;
            if inserted.rows_affected() != 1 {
                return Ok(err(
                    StatusCode::CONFLICT,
                    "username unavailable or invitation already pending",
                ));
            }
            audit(&mut tx, org, actor.id, "org_invitation_issued", &id, now).await?;
            tx.commit().await?;
            // The capability is returned once to the authorized manager. No URL
            // query/path, mailing, external request, or automatic login.
            Ok(reply(
                StatusCode::CREATED,
                json!({"invitation":{"id":id,"username":username,"created_at":now,"expires_at":expires},"token":token}),
            ))
        }
        Manage::List { .. } => {
            let invites = sqlx::query_as::<_, Listed>(&format!("SELECT i.id,i.username,i.created_at,i.expires_at FROM org_invitation i JOIN users u ON u.id=i.issued_by \
                WHERE i.org_id=? AND i.boot_id=? AND i.expires_at>{CLOCK} AND u.role=i.issuer_role AND (u.role='root' OR (u.role='admin' AND u.org_id=i.org_id)) ORDER BY i.created_at,i.id"))
                .bind(org).bind(boot_id()).fetch_all(&mut tx).await?;
            tx.commit().await?;
            Ok(reply(StatusCode::OK, json!({"invitations":invites})))
        }
        Manage::Revoke { id, .. } => {
            if !valid_hex(&id) {
                return Ok(gone());
            }
            let removed = sqlx::query("DELETE FROM org_invitation WHERE id=? AND org_id=?")
                .bind(&id)
                .bind(org)
                .execute(&mut tx)
                .await?;
            if removed.rows_affected() != 1 {
                return Ok(gone());
            }
            audit(&mut tx, org, actor.id, "org_invitation_revoked", &id, now).await?;
            tx.commit().await?;
            Ok(reply(StatusCode::OK, json!({"ok":true})))
        }
    }
}

async fn preview(db: &Database, digest: &str) -> Result<Response> {
    let Ok(_permit) = REDEEM_SLOTS.try_acquire() else {
        return Ok(err(
            StatusCode::TOO_MANY_REQUESTS,
            "please try again shortly",
        ));
    };
    let _gate = crate::access_gate().read().await;
    let mut conn = db.read_only().acquire().await?;
    let Some(invite) = active(&mut conn, digest).await? else {
        return Ok(gone());
    };
    Ok(reply(
        StatusCode::OK,
        json!({"username":invite.username,"org_name":invite.org_name,"expires_at":invite.expires_at}),
    ))
}

async fn redeem(db: &Database, digest: &str, name: String, password: String) -> Result<Response> {
    // Rate/concurrency bound applies before the cheap lookup as well as the
    // expensive hash. The permit moves into blocking work so cancellation of
    // the HTTP future does not unbound the actual remaining CPU work.
    let Ok(permit) = REDEEM_SLOTS.try_acquire() else {
        return Ok(err(
            StatusCode::TOO_MANY_REQUESTS,
            "please try again shortly",
        ));
    };
    let Some(name) = display_name(&name).map(str::to_owned) else {
        return Ok(err(StatusCode::BAD_REQUEST, "invalid display name"));
    };
    if !valid_password(&password) {
        return Ok(err(
            StatusCode::BAD_REQUEST,
            "choose a password with at least 12 characters and at most 72 UTF-8 bytes",
        ));
    }
    {
        let _gate = crate::access_gate().read().await;
        let mut conn = db.read_only().acquire().await?;
        if active(&mut conn, digest).await?.is_none() {
            return Ok(gone());
        }
    }
    let password_hash = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        crate::auth::hash_password(&password)
    })
    .await??;
    // Re-resolve with the access write gate and a single SQLite transaction.
    // No database connection or global write lock was held during bcrypt.
    let _gate = crate::access_gate().write().await;
    let mut tx = db.write().begin().await?;
    let Some(invite) = active(&mut tx, digest).await? else {
        return Ok(gone());
    };
    let now = clock(&mut tx).await?;
    if !seat_available(
        &mut tx,
        invite.org_id,
        crate::licence::plan_for(invite.org_id, now).seats(),
    )
    .await?
    {
        return Ok(err(
            StatusCode::FORBIDDEN,
            "organization seat limit reached",
        ));
    }
    // Consume before the user-insert invalidation trigger, inside this same
    // transaction. An insert conflict or audit failure rolls back consumption.
    let removed = sqlx::query(&format!("DELETE FROM org_invitation WHERE id=? AND token_hash=? AND boot_id=? AND expires_at>{CLOCK}"))
        .bind(&invite.id).bind(digest).bind(boot_id()).execute(&mut tx).await?;
    if removed.rows_affected() != 1 {
        return Ok(gone());
    }
    let inserted = sqlx::query("INSERT INTO users(email,name,password_hash,role,org_id) VALUES(?,?,?,'user',?) ON CONFLICT(email) DO NOTHING")
        .bind(&invite.username).bind(name).bind(password_hash).bind(invite.org_id).execute(&mut tx).await?;
    if inserted.rows_affected() != 1 {
        tx.rollback().await?;
        return Ok(gone());
    }
    audit(
        &mut tx,
        invite.org_id,
        inserted.last_insert_rowid(),
        "org_invitation_accepted",
        &invite.id,
        now,
    )
    .await?;
    tx.commit().await?;
    // The recipient signs in separately. Never create a session or modify an
    // existing account. A lost acknowledgement must not replay the link.
    Ok(reply(
        StatusCode::OK,
        json!({"ok":true,"username":invite.username}),
    ))
}

fn with_db(db: Database) -> impl Filter<Extract = (Database,), Error = Infallible> + Clone {
    warp::any().map(move || db.clone())
}
async fn manage(
    marker: Option<String>,
    cookie: Option<String>,
    db: Database,
    body: bytes::Bytes,
) -> Result<Response, Rejection> {
    if marker.as_deref() != Some("1") {
        return Ok(err(StatusCode::FORBIDDEN, "forbidden"));
    }
    let Ok(action) = serde_json::from_slice::<Manage>(&body) else {
        return Ok(err(StatusCode::BAD_REQUEST, "invalid invitation action"));
    };
    Ok(manage_inner(&db, cookie, action)
        .await
        .unwrap_or_else(|_| busy()))
}
async fn accept(
    marker: Option<String>,
    db: Database,
    body: bytes::Bytes,
) -> Result<Response, Rejection> {
    if marker.as_deref() != Some("1") {
        return Ok(err(StatusCode::FORBIDDEN, "forbidden"));
    }
    let Ok(action) = serde_json::from_slice::<Accept>(&body) else {
        return Ok(err(StatusCode::BAD_REQUEST, "invalid invitation action"));
    };
    let response = match action {
        Accept::Preview { token } => match token_digest(&token) {
            Some(hash) => preview(&db, &hash).await,
            None => Ok(gone()),
        },
        Accept::Redeem {
            token,
            name,
            password,
        } => match token_digest(&token) {
            Some(hash) => redeem(&db, &hash, name, password).await,
            None => Ok(gone()),
        },
    };
    Ok(response.unwrap_or_else(|_| busy()))
}

pub(crate) fn routes(
    db: Database,
) -> impl Filter<Extract = (Response,), Error = Rejection> + Clone {
    let manage = warp::path!("org-invitations")
        .and(warp::post())
        .and(warp::header::optional::<String>("x-cortex-invite-action"))
        .and(warp::cookie::optional::<String>(SESSION_COOKIE))
        .and(with_db(db.clone()))
        .and(warp::body::content_length_limit(MAX_BODY))
        .and(warp::body::bytes())
        .and_then(manage);
    let accept = warp::path!("accept-invitation")
        .and(warp::post())
        .and(warp::header::optional::<String>("x-cortex-invite-action"))
        .and(with_db(db))
        .and(warp::body::content_length_limit(MAX_BODY))
        .and(warp::body::bytes())
        .and_then(accept);
    manage.or(accept).unify().boxed()
}

#[cfg(test)]
mod tests {
    use super::*;
    // Tests that redeem share the same deliberate process-wide CPU bound.
    static SERIAL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    const ROOT: &str = "1111111111111111111111111111111111111111111111111111111111111111";
    const ADMIN: &str = "2222222222222222222222222222222222222222222222222222222222222222";
    const OTHER: &str = "3333333333333333333333333333333333333333333333333333333333333333";
    const MEMBER: &str = "4444444444444444444444444444444444444444444444444444444444444444";
    const PASSWORD: &str = "fixture-only-passphrase";
    struct Fixture {
        db: Database,
        a: i64,
        b: i64,
        admin: i64,
    }
    async fn fixture() -> Fixture {
        let db = Database::new("sqlite::memory:").await.unwrap();
        let a = db
            .create_org("Fixture Alpha", "fixture-alpha", 1)
            .await
            .unwrap()
            .id;
        let b = db
            .create_org("Fixture Beta", "fixture-beta", 1)
            .await
            .unwrap()
            .id;
        for (username, role, org, cookie) in [
            ("root-fixture", "root", None, ROOT),
            ("admin-fixture", "admin", Some(a), ADMIN),
            ("other-fixture", "admin", Some(b), OTHER),
            ("member-fixture", "user", Some(a), MEMBER),
        ] {
            assert!(db
                .create_user_if_absent(username, username, "synthetic-hash", role, org)
                .await
                .unwrap());
            let user = db.get_user_by_email(username).await.unwrap().unwrap();
            db.create_session(cookie, user.id, i64::MAX / 2)
                .await
                .unwrap();
        }
        let admin = db
            .get_user_by_email("admin-fixture")
            .await
            .unwrap()
            .unwrap()
            .id;
        Fixture { db, a, b, admin }
    }
    type Resp = warp::http::Response<bytes::Bytes>;
    fn json_body(response: &Resp) -> Value {
        serde_json::from_slice(response.body()).unwrap()
    }
    async fn request(
        db: &Database,
        path: &str,
        cookie: Option<&str>,
        marker: bool,
        action: Value,
    ) -> Resp {
        let api = routes(db.clone());
        let mut req = warp::test::request()
            .method("POST")
            .path(path)
            .json(&action);
        if marker {
            req = req.header("x-cortex-invite-action", "1");
        }
        if let Some(cookie) = cookie {
            req = req.header("cookie", format!("{SESSION_COOKIE}={cookie}"));
        }
        req.reply(&api).await
    }
    async fn manage_req(db: &Database, cookie: &str, action: Value) -> Resp {
        request(db, "/org-invitations", Some(cookie), true, action).await
    }
    async fn accept_req(db: &Database, action: Value) -> Resp {
        request(db, "/accept-invitation", None, true, action).await
    }
    async fn issue(db: &Database, org: i64, cookie: &str, username: &str) -> (String, String) {
        let response = manage_req(
            db,
            cookie,
            json!({"action":"issue","org_id":org,"username":username}),
        )
        .await;
        assert_eq!(response.status(), StatusCode::CREATED);
        assert_eq!(response.headers()["cache-control"], "no-store");
        let data = json_body(&response);
        (
            data["invitation"]["id"].as_str().unwrap().into(),
            data["token"].as_str().unwrap().into(),
        )
    }
    async fn redeem_req(db: &Database, token: &str) -> Resp {
        accept_req(
            db,
            json!({"action":"redeem","token":token,"name":"Fixture Human","password":PASSWORD}),
        )
        .await
    }
    async fn preview_req(db: &Database, token: &str) -> Resp {
        accept_req(db, json!({"action":"preview","token":token})).await
    }

    #[tokio::test]
    async fn explicit_one_time_account_no_session_and_no_bearer_or_hash_in_lists_or_audit() {
        let _serial = SERIAL.lock().await;
        let f = fixture().await;
        let (id, token) = issue(&f.db, f.a, ADMIN, "  New.Team  ").await;
        assert!(valid_hex(&id) && valid_hex(&token) && id != token);
        assert!(f.db.get_user_by_email("new.team").await.unwrap().is_none());
        let stored: String = sqlx::query_scalar("SELECT token_hash FROM org_invitation WHERE id=?")
            .bind(&id)
            .fetch_one(f.db.read_only())
            .await
            .unwrap();
        assert_eq!(token_digest(&token).unwrap(), stored);
        assert_ne!(stored, token);
        let list = manage_req(&f.db, ADMIN, json!({"action":"list","org_id":f.a})).await;
        assert_eq!(list.status(), StatusCode::OK);
        let listing = json_body(&list);
        assert_eq!(listing["invitations"][0]["username"], "new.team");
        assert!(!listing.to_string().contains(&token) && !listing.to_string().contains(&stored));
        let bad_marker = request(
            &f.db,
            "/accept-invitation",
            None,
            false,
            json!({"action":"preview","token":token}),
        )
        .await;
        assert_eq!(bad_marker.status(), StatusCode::FORBIDDEN);
        let preview = preview_req(&f.db, &token).await;
        assert_eq!(preview.status(), StatusCode::OK);
        assert_eq!(preview.headers()["cache-control"], "no-store");
        assert_eq!(json_body(&preview)["org_name"], "Fixture Alpha");
        assert!(!json_body(&preview).to_string().contains(&token));
        // Extra caller-supplied role/org fields cannot expand the capability.
        let overpost = accept_req(&f.db, json!({"action":"redeem","token":token,"name":"Fixture","password":PASSWORD,"role":"root","org_id":f.b})).await;
        assert_eq!(overpost.status(), StatusCode::BAD_REQUEST);
        let bad_password = accept_req(
            &f.db,
            json!({"action":"redeem","token":token,"name":"Fixture","password":"short"}),
        )
        .await;
        assert_eq!(bad_password.status(), StatusCode::BAD_REQUEST);
        let sessions = f.db.table_rows("session").await.unwrap();
        let response = redeem_req(&f.db, &token).await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()["cache-control"], "no-store");
        assert!(!response.headers().contains_key("set-cookie"));
        assert_eq!(json_body(&response)["username"], "new.team");
        let new = f.db.get_user_by_email("new.team").await.unwrap().unwrap();
        assert_eq!(new.role, "user");
        assert_eq!(new.org_id, Some(f.a));
        assert!(crate::auth::verify_password(PASSWORD, &new.password_hash));
        assert_eq!(f.db.table_rows("session").await.unwrap(), sessions);
        assert_eq!(f.db.table_rows("org_invitation").await.unwrap(), 0);
        assert_eq!(redeem_req(&f.db, &token).await.status(), StatusCode::GONE);
        let details: Vec<String> = sqlx::query_scalar(
            "SELECT COALESCE(detail,'') FROM audit WHERE action LIKE 'org_invitation_%'",
        )
        .fetch_all(f.db.read_only())
        .await
        .unwrap();
        assert_eq!(details.len(), 2);
        assert!(details
            .iter()
            .all(|d| !d.contains(&token) && !d.contains(&stored)));
    }

    #[tokio::test]
    async fn fresh_manager_scope_revoke_and_no_issuer_aba() {
        let _serial = SERIAL.lock().await;
        let f = fixture().await;
        let action = json!({"action":"issue","org_id":f.a,"username":"new-person"});
        assert_eq!(
            manage_req(&f.db, MEMBER, action.clone()).await.status(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            manage_req(&f.db, OTHER, action.clone()).await.status(),
            StatusCode::FORBIDDEN
        );
        let (id, token) = issue(&f.db, f.a, ADMIN, "new-person").await;
        assert_eq!(
            manage_req(&f.db, OTHER, json!({"action":"list","org_id":f.a}))
                .await
                .status(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            manage_req(
                &f.db,
                OTHER,
                json!({"action":"revoke","org_id":f.b,"id":id})
            )
            .await
            .status(),
            StatusCode::GONE
        );
        assert_eq!(preview_req(&f.db, &token).await.status(), StatusCode::OK);
        assert_eq!(
            manage_req(
                &f.db,
                ADMIN,
                json!({"action":"revoke","org_id":f.a,"id":id})
            )
            .await
            .status(),
            StatusCode::OK
        );
        assert_eq!(preview_req(&f.db, &token).await.status(), StatusCode::GONE);
        let (_, prior) = issue(&f.db, f.a, ADMIN, "prior-person").await;
        sqlx::query("UPDATE users SET role='user' WHERE id=?")
            .bind(f.admin)
            .execute(f.db.write())
            .await
            .unwrap();
        sqlx::query("UPDATE users SET role='admin' WHERE id=?")
            .bind(f.admin)
            .execute(f.db.write())
            .await
            .unwrap();
        assert_eq!(preview_req(&f.db, &prior).await.status(), StatusCode::GONE);
        let (_, org_prior) = issue(&f.db, f.a, ADMIN, "org-person").await;
        sqlx::query("UPDATE users SET org_id=? WHERE id=?")
            .bind(f.b)
            .bind(f.admin)
            .execute(f.db.write())
            .await
            .unwrap();
        sqlx::query("UPDATE users SET org_id=? WHERE id=?")
            .bind(f.a)
            .bind(f.admin)
            .execute(f.db.write())
            .await
            .unwrap();
        assert_eq!(
            preview_req(&f.db, &org_prior).await.status(),
            StatusCode::GONE
        );
        // Deliberately prime a cached session then revoke its underlying row
        // without the cache-wiping helper. Issuance uses the live session row.
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs() as i64;
        assert!(f.db.get_session_user(ADMIN, now).await.unwrap().is_some());
        sqlx::query("DELETE FROM session WHERE token_digest=?")
            .bind(crate::auth::session_token_digest(ADMIN))
            .execute(f.db.write())
            .await
            .unwrap();
        assert!(
            f.db.get_session_user(ADMIN, now).await.unwrap().is_some(),
            "cached fixture identity remains stale"
        );
        assert_eq!(
            manage_req(&f.db, ADMIN, action).await.status(),
            StatusCode::UNAUTHORIZED
        );
        let (_, root_token) = issue(&f.db, f.a, ROOT, "root-issued-member").await;
        assert_eq!(
            preview_req(&f.db, &root_token).await.status(),
            StatusCode::OK
        );
    }

    #[tokio::test]
    async fn expiry_restart_restore_and_username_conflict_are_terminal() {
        let _serial = SERIAL.lock().await;
        let f = fixture().await;
        let (id, expired) = issue(&f.db, f.a, ADMIN, "expired-user").await;
        sqlx::query("UPDATE org_invitation SET created_at=1,expires_at=2 WHERE id=?")
            .bind(&id)
            .execute(f.db.write())
            .await
            .unwrap();
        assert_eq!(
            preview_req(&f.db, &expired).await.status(),
            StatusCode::GONE
        );
        let (id, restarted) = issue(&f.db, f.a, ADMIN, "restart-user").await;
        let other_boot = if boot_id() == ROOT { OTHER } else { ROOT };
        sqlx::query("UPDATE org_invitation SET boot_id=? WHERE id=?")
            .bind(other_boot)
            .bind(&id)
            .execute(f.db.write())
            .await
            .unwrap();
        assert_eq!(
            preview_req(&f.db, &restarted).await.status(),
            StatusCode::GONE
        );
        let (_, taken) = issue(&f.db, f.a, ADMIN, "taken-user").await;
        f.db.create_user_if_absent(
            "taken-user",
            "Separately provisioned",
            "synthetic-hash",
            "user",
            Some(f.b),
        )
        .await
        .unwrap();
        sqlx::query("DELETE FROM users WHERE email='taken-user'")
            .execute(f.db.write())
            .await
            .unwrap();
        assert_eq!(preview_req(&f.db, &taken).await.status(), StatusCode::GONE);
        let (_, before_restore) = issue(&f.db, f.a, ADMIN, "restore-user").await;
        let snapshot = f.db.export_snapshot().await.unwrap();
        assert!(snapshot.get("org_invitation").is_none());
        let tables: Vec<(String, Vec<Value>)> = Database::MIGRATE_TABLES
            .iter()
            .map(|name| {
                (
                    (*name).to_owned(),
                    snapshot[*name].as_array().unwrap().clone(),
                )
            })
            .collect();
        f.db.import_replace_all(&tables).await.unwrap();
        assert_eq!(f.db.table_rows("org_invitation").await.unwrap(), 0);
        assert_eq!(
            preview_req(&f.db, &before_restore).await.status(),
            StatusCode::GONE
        );
    }

    #[tokio::test]
    async fn redemption_race_and_audit_failure_rollback_do_not_spend_or_duplicate_an_account() {
        let _serial = SERIAL.lock().await;
        let f = fixture().await;
        let (_, token) = issue(&f.db, f.a, ADMIN, "race-user").await;
        let (first, second) = tokio::join!(redeem_req(&f.db, &token), redeem_req(&f.db, &token));
        let statuses = [first.status(), second.status()];
        assert_eq!(statuses.iter().filter(|&&s| s == StatusCode::OK).count(), 1);
        assert_eq!(
            statuses.iter().filter(|&&s| s == StatusCode::GONE).count(),
            1
        );
        let (_, retry) = issue(&f.db, f.a, ADMIN, "rollback-user").await;
        sqlx::query("CREATE TRIGGER fixture_fail_audit BEFORE INSERT ON audit WHEN NEW.action='org_invitation_accepted' BEGIN SELECT RAISE(ABORT,'synthetic audit failure'); END")
            .execute(f.db.write()).await.unwrap();
        assert_eq!(
            redeem_req(&f.db, &retry).await.status(),
            StatusCode::SERVICE_UNAVAILABLE
        );
        assert!(f
            .db
            .get_user_by_email("rollback-user")
            .await
            .unwrap()
            .is_none());
        assert_eq!(preview_req(&f.db, &retry).await.status(), StatusCode::OK);
        sqlx::query("DROP TRIGGER fixture_fail_audit")
            .execute(f.db.write())
            .await
            .unwrap();
        assert_eq!(redeem_req(&f.db, &retry).await.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn full_server_routes_are_explicit_post_and_no_store() {
        let _serial = SERIAL.lock().await;
        let f = fixture().await;
        let api = crate::server(crate::ServerConfig {
            database: Some(f.db.clone()),
            ..Default::default()
        });
        let issued = warp::test::request()
            .method("POST")
            .path("/api/org-invitations")
            .header("x-cortex-invite-action", "1")
            .header("cookie", format!("{SESSION_COOKIE}={ROOT}"))
            .json(&json!({"action":"issue","org_id":f.a,"username":"full-route-fixture"}))
            .reply(&api)
            .await;
        assert_eq!(issued.status(), StatusCode::CREATED);
        assert_eq!(issued.headers()["cache-control"], "no-store");
        assert_eq!(issued.headers()["referrer-policy"], "no-referrer");
        let token = json_body(&issued)["token"].as_str().unwrap().to_owned();
        let inspected = warp::test::request()
            .method("POST")
            .path("/api/accept-invitation")
            .header("x-cortex-invite-action", "1")
            .json(&json!({"action":"preview","token":token}))
            .reply(&api)
            .await;
        assert_eq!(inspected.status(), StatusCode::OK);
        assert_eq!(inspected.headers()["cache-control"], "no-store");
        assert_eq!(json_body(&inspected)["username"], "full-route-fixture");
        let too_large = warp::test::request()
            .method("POST")
            .path("/api/accept-invitation")
            .header("x-cortex-invite-action", "1")
            .json(&json!({"action":"preview","token":"x".repeat(MAX_BODY as usize + 1)}))
            .reply(&api)
            .await;
        assert_eq!(too_large.status(), StatusCode::PAYLOAD_TOO_LARGE);
    }

    #[tokio::test]
    async fn seat_check_counts_only_current_organization_nonroot_accounts() {
        let f = fixture().await;
        let mut conn = f.db.write().acquire().await.unwrap();
        // Alpha has admin and member, Beta has only its other admin. Root
        // isn't in either org. The same helper is used at issue and redeem.
        assert!(!seat_available(&mut conn, f.a, 2).await.unwrap());
        assert!(seat_available(&mut conn, f.a, 3).await.unwrap());
        assert!(seat_available(&mut conn, f.b, 2).await.unwrap());
    }
}
