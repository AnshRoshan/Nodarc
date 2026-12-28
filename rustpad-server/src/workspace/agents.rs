//! A deliberately small, group-scoped external runner transport. The runner
//! receives only an explicit prompt and may answer that request once; it has no
//! human session, conversation/history, files, network tools or command API.
use super::{epk_header, err, now_secs, scope_ok, with_db};
use crate::{
    auth::{DatabaseBusy, Forbidden, Unauthorized, SESSION_COOKIE},
    crypto,
    database::{Database, Group},
};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::sync::OnceLock;
use tokio::sync::Mutex;
use warp::{http::StatusCode, reply::Response, Filter, Rejection};

const PAIR_TTL: i64 = 300;
const RUNNER_TTL: i64 = 3600;
const TURN_TTL: i64 = 600;
const MAX_PROMPT: usize = 4000;
const MAX_REPLY: usize = 8000;
const MAX_BODY: u64 = 64 * 1024;

// The instance already uses a single process and SQLite connection. Queue
// agent operations on their private mutex before taking the shared access read
// gate, so queued requests cannot delay permission changes. Group membership
// changes/imports take the existing write gate; none may interleave an agent
// authorization check and its action. No other path takes this private mutex.
fn agent_gate() -> &'static Mutex<()> {
    static GATE: OnceLock<Mutex<()>> = OnceLock::new();
    GATE.get_or_init(|| Mutex::new(()))
}

fn random_token() -> String {
    let mut bytes = [0_u8; 32];
    rand::thread_rng().fill_bytes(&mut bytes);
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

// No bearer token survives a process restart, including restoration of an old
// SQLite file. The boot identifier is not a credential.
fn boot_id() -> &'static str {
    static BOOT: OnceLock<String> = OnceLock::new();
    BOOT.get_or_init(random_token)
}

fn digest(token: &str) -> String {
    Sha256::digest(token.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn credential(value: Option<String>) -> Result<String, Rejection> {
    let header = value.ok_or_else(|| warp::reject::custom(Unauthorized))?;
    let token = header
        .strip_prefix("Bearer ")
        .filter(|s| s.len() == 64 && s.bytes().all(|c| c.is_ascii_hexdigit()))
        .ok_or_else(|| warp::reject::custom(Unauthorized))?;
    Ok(digest(token))
}

fn database_error(e: sqlx::Error) -> Rejection {
    warp::reject::custom(DatabaseBusy(e.into()))
}

fn no_store(mut response: Response) -> Response {
    response.headers_mut().insert(
        warp::http::header::CACHE_CONTROL,
        warp::http::HeaderValue::from_static("no-store"),
    );
    response
}

fn reply(epk: &Option<String>, value: Value) -> Response {
    no_store(crypto::seal_reply(epk, &value))
}

fn conflict(message: &str) -> Response {
    no_store(err(StatusCode::CONFLICT, message))
}

fn bounded_text(value: &str, max: usize) -> Option<&str> {
    let value = value.trim();
    if !value.is_empty() && value.len() <= max {
        Some(value)
    } else {
        None
    }
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
enum HumanAction {
    Enroll {},
    Revoke {},
    Ask { prompt: String },
    Cancel { turn_id: String },
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
enum RunnerAction {
    Pair {},
    Claim {},
    Reply { turn_id: String, response: String },
}

#[derive(sqlx::FromRow)]
struct Bridge {
    group_id: i64,
    manager_id: i64,
    expires_at: i64,
    paired: bool,
}

const CLOCK: &str = "CAST(strftime('%s','now') AS INTEGER)";

async fn bridge(db: &Database, group: i64) -> Result<Option<Bridge>, Rejection> {
    sqlx::query_as::<_, Bridge>(
        "SELECT group_id, manager_id, expires_at, runner_hash IS NOT NULL AS paired          FROM group_agent_bridge WHERE group_id=? AND boot_id=? AND expires_at>CAST(strftime('%s','now') AS INTEGER)",
    ).bind(group).bind(boot_id()).fetch_optional(db.read_only()).await.map_err(database_error)
}

// Resolve the live session and group membership *inside* the access gate,
// without auth-cache hits. A whole-instance import can replace numeric IDs and
// destroy sessions while a request waited for this lock. Cached identities (or
// a previously resolved User) must never authorize work in the new dataset.
#[derive(sqlx::FromRow)]
struct Actor {
    id: i64,
    role: String,
    org_id: Option<i64>,
}

async fn session_actor(db: &Database, cookie: Option<String>) -> Result<Actor, Rejection> {
    let token = cookie.ok_or_else(|| warp::reject::custom(Unauthorized))?;
    sqlx::query_as::<_, Actor>(
        "SELECT u.id,u.role,u.org_id FROM session s JOIN users u ON u.id=s.user_id
         WHERE s.token_digest=? AND s.expires_at>CAST(strftime('%s','now') AS INTEGER)",
    )
    .bind(crate::auth::session_token_digest(&token))
    .fetch_optional(db.read_only())
    .await
    .map_err(database_error)?
    .ok_or_else(|| warp::reject::custom(Unauthorized))
}

async fn live_actor(db: &Database, id: i64) -> Result<Option<Actor>, Rejection> {
    sqlx::query_as::<_, Actor>("SELECT id,role,org_id FROM users WHERE id=?")
        .bind(id)
        .fetch_optional(db.read_only())
        .await
        .map_err(database_error)
}

async fn accessible_group(
    db: &Database,
    actor: &Actor,
    group_id: i64,
) -> Result<Option<Group>, Rejection> {
    let Some(group) = db
        .get_group(group_id)
        .await
        .map_err(|e| warp::reject::custom(DatabaseBusy(e)))?
    else {
        return Ok(None);
    };
    if actor.role == "root" {
        return Ok(Some(group));
    }
    if actor.org_id != Some(group.org_id) {
        return Ok(None);
    }
    if actor.role == "admin" {
        return Ok(Some(group));
    }
    let member = if group.scope == "group" {
        sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS(SELECT 1 FROM group_member WHERE group_id=? AND user_id=?)",
        )
        .bind(group_id)
        .bind(actor.id)
        .fetch_one(db.read_only())
        .await
        .map_err(database_error)?
    } else {
        false
    };
    Ok(
        if scope_ok(&group.scope, group.created_by, actor.id, member) {
            Some(group)
        } else {
            None
        },
    )
}

fn group_manager(actor: &Actor, group: &Group) -> bool {
    actor.role == "root" || actor.role == "admin" || group.created_by == actor.id
}

async fn manager_is_current(db: &Database, b: &Bridge) -> Result<bool, Rejection> {
    let Some(manager) = live_actor(db, b.manager_id).await? else {
        return Ok(false);
    };
    Ok(accessible_group(db, &manager, b.group_id)
        .await?
        .is_some_and(|g| group_manager(&manager, &g)))
}

// Kept separate from ordinary user-authored chat records. Never accept an
// author/role/organization/group ID from the runner.
#[derive(Serialize, sqlx::FromRow)]
struct Turn {
    id: String,
    requester_id: i64,
    state: String,
    prompt: String,
    response: Option<String>,
    expires_at: i64,
}

async fn active_turn(db: &Database, group: i64) -> Result<Option<Turn>, Rejection> {
    sqlx::query_as::<_, Turn>(
        "SELECT id, requester_id, state, prompt, response, expires_at FROM group_agent_turn          WHERE group_id=? AND expires_at>CAST(strftime('%s','now') AS INTEGER)",
    ).bind(group).fetch_optional(db.read_only()).await.map_err(database_error)
}

async fn requester_is_current(db: &Database, group: i64, id: i64) -> Result<bool, Rejection> {
    let Some(actor) = live_actor(db, id).await? else {
        return Ok(false);
    };
    Ok(accessible_group(db, &actor, group).await?.is_some())
}

async fn runner_bridge(db: &Database, hash: &str, pairing: bool) -> Result<Bridge, Rejection> {
    let sql = if pairing {
        "SELECT group_id, manager_id, expires_at, 0 AS paired FROM group_agent_bridge          WHERE pairing_hash=? AND boot_id=? AND expires_at>CAST(strftime('%s','now') AS INTEGER)"
    } else {
        "SELECT group_id, manager_id, expires_at, 1 AS paired FROM group_agent_bridge          WHERE runner_hash=? AND boot_id=? AND expires_at>CAST(strftime('%s','now') AS INTEGER)"
    };
    let b = sqlx::query_as::<_, Bridge>(sql)
        .bind(hash)
        .bind(boot_id())
        .fetch_optional(db.read_only())
        .await
        .map_err(database_error)?
        .ok_or_else(|| warp::reject::custom(Unauthorized))?;
    if !manager_is_current(db, &b).await? {
        return Err(warp::reject::custom(Unauthorized));
    }
    Ok(b)
}

async fn get_group_agent(
    group: i64,
    cookie: Option<String>,
    db: Database,
    epk: Option<String>,
) -> Result<Response, Rejection> {
    let _agent = agent_gate().lock().await;
    let _access = crate::access_gate().read().await;
    let user = session_actor(&db, cookie).await?;
    accessible_group(&db, &user, group)
        .await?
        .ok_or_else(|| warp::reject::custom(Forbidden))?;
    let mut status = json!({ "kind": "external_agent", "state": "not_enrolled", "turn": null });
    if let Some(b) = bridge(&db, group).await? {
        if manager_is_current(&db, &b).await? {
            status = json!({
                "kind": "external_agent",
                "state": if b.paired { "paired" } else { "awaiting_pairing" },
                "expires_at": b.expires_at,
                "turn": active_turn(&db, group).await?,
            });
        }
    }
    Ok(reply(&epk, status))
}

async fn human_action(
    group: i64,
    cookie: Option<String>,
    db: Database,
    epk: Option<String>,
    marker: String,
    body: bytes::Bytes,
) -> Result<Response, Rejection> {
    // Same-origin browser mutations require an explicit custom header (not a
    // cross-site HTML form). Existing chat encryption is used when requested.
    if marker != "1" {
        return Err(warp::reject::custom(Forbidden));
    }
    let _agent = agent_gate().lock().await;
    let _access = crate::access_gate().read().await;
    let user = session_actor(&db, cookie).await?;
    let authorized = accessible_group(&db, &user, group)
        .await?
        .ok_or_else(|| warp::reject::custom(Forbidden))?;
    let action: HumanAction =
        match crypto::open_request(&epk, &body).and_then(|raw| serde_json::from_slice(&raw).ok()) {
            Some(action) => action,
            None => {
                return Ok(no_store(err(
                    StatusCode::BAD_REQUEST,
                    "invalid agent action",
                )))
            }
        };
    let can_manage = group_manager(&user, &authorized);
    match action {
        HumanAction::Enroll {} => {
            if !can_manage {
                return Err(warp::reject::custom(Forbidden));
            }
            // Do not displace a live runner implicitly. Explicit revoke first.
            if bridge(&db, group).await?.is_some() {
                return Ok(conflict("revoke the existing enrollment first"));
            }
            let pairing = random_token();
            let expires = now_secs() + PAIR_TTL;
            let mut tx = db.write().begin().await.map_err(database_error)?;
            sqlx::query("DELETE FROM group_agent_bridge WHERE group_id=?")
                .bind(group)
                .execute(&mut *tx)
                .await
                .map_err(database_error)?;
            sqlx::query("INSERT INTO group_agent_bridge (group_id,manager_id,boot_id,pairing_hash,expires_at) VALUES (?,?,?,?,?)")
                .bind(group).bind(user.id).bind(boot_id()).bind(digest(&pairing)).bind(expires)
                .execute(&mut *tx).await.map_err(database_error)?;
            tx.commit().await.map_err(database_error)?;
            Ok(reply(
                &epk,
                json!({"pairing_token":pairing,"expires_at":expires}),
            ))
        }
        HumanAction::Revoke {} => {
            if !can_manage {
                return Err(warp::reject::custom(Forbidden));
            }
            sqlx::query("DELETE FROM group_agent_bridge WHERE group_id=?")
                .bind(group)
                .execute(db.write())
                .await
                .map_err(database_error)?;
            Ok(reply(&epk, json!({"ok":true})))
        }
        HumanAction::Ask { prompt } => {
            let prompt = match bounded_text(&prompt, MAX_PROMPT) {
                Some(v) => v,
                None => {
                    return Ok(no_store(err(
                        StatusCode::BAD_REQUEST,
                        "invalid or oversized prompt",
                    )))
                }
            };
            let b = match bridge(&db, group).await? {
                Some(b) if b.paired => b,
                _ => return Ok(conflict("no paired agent")),
            };
            if !manager_is_current(&db, &b).await? {
                return Ok(conflict("no paired agent"));
            }
            let id = random_token();
            let expiry = (now_secs() + TURN_TTL).min(b.expires_at);
            // Single pending turn. Never replace an unexpired claimed/queued
            // request; completion, explicit cancel or expiry frees the slot.
            let inserted = sqlx::query(
                "INSERT INTO group_agent_turn (group_id,id,requester_id,state,prompt,expires_at)                  SELECT group_id,?,?,'queued',?,? FROM group_agent_bridge                  WHERE group_id=? AND boot_id=? AND runner_hash IS NOT NULL AND expires_at>CAST(strftime('%s','now') AS INTEGER)                  ON CONFLICT(group_id) DO UPDATE SET id=excluded.id,requester_id=excluded.requester_id,                 state='queued',prompt=excluded.prompt,response=NULL,expires_at=excluded.expires_at                  WHERE group_agent_turn.state IN ('completed','cancelled') OR group_agent_turn.expires_at<=CAST(strftime('%s','now') AS INTEGER)",
            ).bind(&id).bind(user.id).bind(prompt).bind(expiry).bind(group).bind(boot_id())
              .execute(db.write()).await.map_err(database_error)?;
            if inserted.rows_affected() != 1 {
                return Ok(conflict(
                    "an agent request is already pending or enrollment expired",
                ));
            }
            Ok(reply(
                &epk,
                json!({"turn_id":id,"state":"queued","expires_at":expiry}),
            ))
        }
        HumanAction::Cancel { turn_id } => {
            let turn = match active_turn(&db, group).await? {
                Some(turn) if turn.id == turn_id => turn,
                _ => return Ok(conflict("agent request no longer pending")),
            };
            if turn.requester_id != user.id && !can_manage {
                return Err(warp::reject::custom(Forbidden));
            }
            let updated = sqlx::query(
                "UPDATE group_agent_turn SET state='cancelled',prompt='',response=NULL                  WHERE group_id=? AND id=? AND state IN ('queued','claimed') AND expires_at>CAST(strftime('%s','now') AS INTEGER)",
            ).bind(group).bind(turn_id).execute(db.write()).await.map_err(database_error)?;
            if updated.rows_affected() != 1 {
                return Ok(conflict("agent request no longer pending"));
            }
            Ok(reply(&epk, json!({"ok":true})))
        }
    }
}

async fn runner_action(
    db: Database,
    authorization: Option<String>,
    action: RunnerAction,
) -> Result<Response, Rejection> {
    let hash = credential(authorization)?;
    let _agent = agent_gate().lock().await;
    let _access = crate::access_gate().read().await;
    let b = runner_bridge(&db, &hash, matches!(action, RunnerAction::Pair {})).await?;
    match action {
        RunnerAction::Pair {} => {
            let token = random_token();
            let expiry = now_secs() + RUNNER_TTL;
            let changed = sqlx::query(
                "UPDATE group_agent_bridge SET runner_hash=?,pairing_hash=NULL,expires_at=?                  WHERE group_id=? AND pairing_hash=? AND boot_id=? AND expires_at>CAST(strftime('%s','now') AS INTEGER)",
            ).bind(digest(&token)).bind(expiry).bind(b.group_id).bind(hash).bind(boot_id())
             .execute(db.write()).await.map_err(database_error)?;
            if changed.rows_affected() != 1 {
                return Err(warp::reject::custom(Unauthorized));
            }
            Ok(reply(
                &None,
                json!({"runner_token":token,"expires_at":expiry}),
            ))
        }
        RunnerAction::Claim {} => {
            let turn = match active_turn(&db, b.group_id).await? {
                Some(t) if t.state == "queued" => t,
                _ => return Ok(reply(&None, json!({"turn":null}))),
            };
            if !requester_is_current(&db, b.group_id, turn.requester_id).await? {
                return Ok(reply(&None, json!({"turn":null})));
            }
            // No replay after a lost claim acknowledgement. The caller may
            // cancel/replace it, or wait for expiry. No server-side execution.
            let changed = sqlx::query(&format!(
                "UPDATE group_agent_turn SET state='claimed' WHERE group_id=? AND id=? AND state='queued' AND expires_at>{CLOCK}                  AND EXISTS(SELECT 1 FROM group_agent_bridge WHERE group_id=? AND runner_hash=? AND boot_id=? AND expires_at>{CLOCK})"
            )).bind(b.group_id).bind(&turn.id).bind(b.group_id).bind(&hash).bind(boot_id())
             .execute(db.write()).await.map_err(database_error)?;
            if changed.rows_affected() != 1 {
                return Ok(reply(&None, json!({"turn":null})));
            }
            Ok(reply(
                &None,
                json!({"turn":{"id":turn.id,"prompt":turn.prompt,"expires_at":turn.expires_at}}),
            ))
        }
        RunnerAction::Reply { turn_id, response } => {
            let response = match bounded_text(&response, MAX_REPLY) {
                Some(v) => v,
                None => {
                    return Ok(no_store(err(
                        StatusCode::BAD_REQUEST,
                        "invalid or oversized response",
                    )))
                }
            };
            let turn = match active_turn(&db, b.group_id).await? {
                Some(t) if t.state == "claimed" && t.id == turn_id => t,
                _ => return Ok(conflict("agent request no longer claimed")),
            };
            if !requester_is_current(&db, b.group_id, turn.requester_id).await? {
                return Ok(conflict("agent request no longer claimed"));
            }
            let changed = sqlx::query(&format!(
                "UPDATE group_agent_turn SET state='completed',response=? WHERE group_id=? AND id=? AND state='claimed' AND expires_at>{CLOCK}                  AND EXISTS(SELECT 1 FROM group_agent_bridge WHERE group_id=? AND runner_hash=? AND boot_id=? AND expires_at>{CLOCK})"
            )).bind(response).bind(b.group_id).bind(turn_id).bind(b.group_id).bind(hash).bind(boot_id())
             .execute(db.write()).await.map_err(database_error)?;
            if changed.rows_affected() != 1 {
                return Ok(conflict("agent request no longer claimed"));
            }
            Ok(reply(&None, json!({"ok":true})))
        }
    }
}

pub(super) fn routes(
    db: Database,
) -> impl Filter<Extract = (Response,), Error = Rejection> + Clone {
    let status = warp::path!("group-agents" / i64)
        .and(warp::get())
        .and(warp::cookie::optional::<String>(SESSION_COOKIE))
        .and(with_db(db.clone()))
        .and(epk_header())
        .and_then(get_group_agent);
    let human = warp::path!("group-agents" / i64)
        .and(warp::post())
        .and(warp::cookie::optional::<String>(SESSION_COOKIE))
        .and(with_db(db.clone()))
        .and(epk_header())
        .and(warp::header::<String>("x-cortex-agent-action"))
        .and(warp::body::content_length_limit(MAX_BODY))
        .and(warp::body::bytes())
        .and_then(human_action);
    let runner = warp::path!("agent-runner")
        .and(warp::post())
        .and(with_db(db))
        .and(warp::header::optional::<String>("authorization"))
        .and(warp::body::content_length_limit(MAX_BODY))
        .and(warp::body::json())
        .and_then(runner_action);
    status.or(human).unify().or(runner).unify()
}

#[cfg(test)]
mod tests {
    use super::*;

    type HttpResponse = warp::http::Response<bytes::Bytes>;

    fn data(response: &HttpResponse) -> Value {
        serde_json::from_slice(response.body()).unwrap()
    }

    async fn fixture() -> (tempfile::NamedTempFile, Database, i64, i64, i64) {
        let tmp = tempfile::NamedTempFile::new().unwrap();
        let db = Database::new(&format!("sqlite://{}", tmp.path().display()))
            .await
            .unwrap();
        let org = db
            .create_org("Example org", "example-org", 1)
            .await
            .unwrap();
        let other = db
            .create_org("Another org", "another-org", 1)
            .await
            .unwrap();
        for (name, org_id) in [
            ("manager", org.id),
            ("member", org.id),
            ("outside", org.id),
            ("foreign", other.id),
        ] {
            db.create_user_if_absent(name, name, "test-hash", "user", Some(org_id))
                .await
                .unwrap();
            let user = db.get_user_by_email(name).await.unwrap().unwrap();
            db.create_session(&format!("fixture-{name}"), user.id, now_secs() + 3600)
                .await
                .unwrap();
        }
        let manager = db.get_user_by_email("manager").await.unwrap().unwrap();
        let member = db.get_user_by_email("member").await.unwrap().unwrap();
        let outside = db.get_user_by_email("outside").await.unwrap().unwrap();
        let group = db
            .create_group(org.id, "Group one", manager.id, 1, "group")
            .await
            .unwrap();
        db.add_group_member(group.id, member.id, "member")
            .await
            .unwrap();
        let second = db
            .create_group(org.id, "Group two", outside.id, 1, "group")
            .await
            .unwrap();
        (tmp, db, group.id, second.id, member.id)
    }

    async fn human(db: &Database, group: i64, user: &str, action: Value) -> HttpResponse {
        let api = super::super::routes(db.clone(), Default::default(), Default::default(), None)
            .recover(crate::auth::handle_rejection);
        warp::test::request()
            .method("POST")
            .path(&format!("/group-agents/{group}"))
            .header("cookie", format!("authpad_session=fixture-{user}"))
            .header("x-cortex-agent-action", "1")
            .json(&action)
            .reply(&api)
            .await
    }

    async fn status(db: &Database, group: i64, user: &str) -> HttpResponse {
        let api = routes(db.clone()).recover(crate::auth::handle_rejection);
        warp::test::request()
            .method("GET")
            .path(&format!("/group-agents/{group}"))
            .header("cookie", format!("authpad_session=fixture-{user}"))
            .reply(&api)
            .await
    }

    async fn runner(db: &Database, token: &str, action: Value) -> HttpResponse {
        let api = routes(db.clone()).recover(crate::auth::handle_rejection);
        warp::test::request()
            .method("POST")
            .path("/agent-runner")
            .header("authorization", format!("Bearer {token}"))
            .json(&action)
            .reply(&api)
            .await
    }

    async fn enroll(db: &Database, group: i64, manager: &str) -> String {
        let response = human(db, group, manager, json!({"action":"enroll"})).await;
        assert_eq!(response.status(), StatusCode::OK, "{:?}", response.body());
        assert_eq!(response.headers()["cache-control"], "no-store");
        let token = data(&response)["pairing_token"]
            .as_str()
            .unwrap()
            .to_owned();
        let paired = runner(db, &token, json!({"action":"pair"})).await;
        assert_eq!(paired.status(), StatusCode::OK);
        assert_eq!(
            runner(db, &token, json!({"action":"pair"})).await.status(),
            StatusCode::UNAUTHORIZED
        );
        let runner_token = data(&paired)["runner_token"].as_str().unwrap().to_owned();
        assert_ne!(token, runner_token);
        // At rest only hashed credentials; backup format carries neither.
        let stored: (Option<String>, Option<String>) = sqlx::query_as(
            "SELECT pairing_hash,runner_hash FROM group_agent_bridge WHERE group_id=?",
        )
        .bind(group)
        .fetch_one(db.read_only())
        .await
        .unwrap();
        assert_eq!(stored, (None, Some(digest(&runner_token))));
        assert!(db
            .export_snapshot()
            .await
            .unwrap()
            .get("group_agent_bridge")
            .is_none());
        runner_token
    }

    async fn ask(db: &Database, group: i64, who: &str, prompt: &str) -> String {
        let response = human(db, group, who, json!({"action":"ask","prompt":prompt})).await;
        assert_eq!(response.status(), StatusCode::OK, "{:?}", response.body());
        data(&response)["turn_id"].as_str().unwrap().to_owned()
    }

    #[tokio::test]
    async fn external_agent_echo_is_scoped_and_never_impersonates_a_person() {
        let (_tmp, db, group, second, _) = fixture().await;
        assert_eq!(
            human(&db, group, "member", json!({"action":"enroll"}))
                .await
                .status(),
            StatusCode::FORBIDDEN
        );
        for who in ["outside", "foreign"] {
            assert_eq!(
                status(&db, group, who).await.status(),
                StatusCode::FORBIDDEN
            );
            assert_eq!(
                human(
                    &db,
                    group,
                    who,
                    json!({"action":"ask","prompt":"not visible"})
                )
                .await
                .status(),
                StatusCode::FORBIDDEN
            );
        }
        let token = enroll(&db, group, "manager").await;
        let second_token = enroll(&db, second, "outside").await;
        let id = ask(&db, group, "member", "only this explicit prompt").await;
        assert_eq!(
            human(
                &db,
                group,
                "manager",
                json!({"action":"ask","prompt":"cannot replace a pending turn"})
            )
            .await
            .status(),
            StatusCode::CONFLICT
        );
        let claimed = data(&runner(&db, &token, json!({"action":"claim"})).await);
        assert_eq!(claimed["turn"]["id"], id);
        assert_eq!(claimed["turn"]["prompt"], "only this explicit prompt");
        assert_eq!(claimed["turn"].as_object().unwrap().len(), 3);
        assert!(data(&runner(&db, &token, json!({"action":"claim"})).await)["turn"].is_null());
        assert!(
            data(&runner(&db, &second_token, json!({"action":"claim"})).await)["turn"].is_null()
        );
        assert_eq!(
            runner(
                &db,
                &second_token,
                json!({"action":"reply","turn_id":id,"response":"wrong group"})
            )
            .await
            .status(),
            StatusCode::CONFLICT
        );
        // A deterministic read-only runner: no external command or provider.
        let response = format!("Echo: {}", claimed["turn"]["prompt"].as_str().unwrap());
        assert_eq!(
            runner(
                &db,
                &token,
                json!({"action":"reply","turn_id":id,"response":response})
            )
            .await
            .status(),
            StatusCode::OK
        );
        assert_eq!(
            runner(
                &db,
                &token,
                json!({"action":"reply","turn_id":id,"response":"duplicate"})
            )
            .await
            .status(),
            StatusCode::CONFLICT
        );
        let received = data(&status(&db, group, "manager").await);
        assert_eq!(received["kind"], "external_agent");
        assert_eq!(received["turn"]["state"], "completed");
        assert_eq!(received["turn"]["response"], response);
        assert!(received.get("runner_token").is_none());
        assert!(received.get("pairing_token").is_none());
        assert!(data(&status(&db, second, "outside").await)["turn"].is_null());
        assert!(db.list_messages(group, 20).await.unwrap().is_empty());
        assert!(db
            .export_snapshot()
            .await
            .unwrap()
            .get("group_agent_turn")
            .is_none());
    }

    #[tokio::test]
    async fn cancellation_revocation_expiry_and_scope_loss_fence_late_replies() {
        let (_tmp, db, group, _, member) = fixture().await;
        let token = enroll(&db, group, "manager").await;
        let id = ask(&db, group, "member", "cancel me").await;
        assert_eq!(
            runner(&db, &token, json!({"action":"claim"}))
                .await
                .status(),
            StatusCode::OK
        );
        assert_eq!(
            human(
                &db,
                group,
                "member",
                json!({"action":"cancel","turn_id":id})
            )
            .await
            .status(),
            StatusCode::OK
        );
        assert_eq!(
            runner(
                &db,
                &token,
                json!({"action":"reply","turn_id":id,"response":"late"})
            )
            .await
            .status(),
            StatusCode::CONFLICT
        );
        let next = ask(&db, group, "member", "new prompt").await;
        assert_ne!(id, next);
        assert_eq!(
            human(
                &db,
                group,
                "member",
                json!({"action":"cancel","turn_id":id})
            )
            .await
            .status(),
            StatusCode::CONFLICT
        );
        let _ = runner(&db, &token, json!({"action":"claim"})).await;
        db.remove_group_member(group, member).await.unwrap();
        db.add_group_member(group, member, "member").await.unwrap();
        assert_eq!(
            runner(
                &db,
                &token,
                json!({"action":"reply","turn_id":next,"response":"stale before rejoin"})
            )
            .await
            .status(),
            StatusCode::CONFLICT
        );

        let id = ask(&db, group, "manager", "expire this").await;
        let _ = runner(&db, &token, json!({"action":"claim"})).await;
        sqlx::query("UPDATE group_agent_turn SET expires_at=0 WHERE group_id=?")
            .bind(group)
            .execute(db.write())
            .await
            .unwrap();
        assert_eq!(
            runner(
                &db,
                &token,
                json!({"action":"reply","turn_id":id,"response":"late"})
            )
            .await
            .status(),
            StatusCode::CONFLICT
        );
        let id = ask(&db, group, "manager", "revoke this").await;
        let _ = runner(&db, &token, json!({"action":"claim"})).await;
        assert_eq!(
            human(&db, group, "manager", json!({"action":"revoke"}))
                .await
                .status(),
            StatusCode::OK
        );
        assert_eq!(
            runner(
                &db,
                &token,
                json!({"action":"reply","turn_id":id,"response":"revoked"})
            )
            .await
            .status(),
            StatusCode::UNAUTHORIZED
        );
        let renewed = enroll(&db, group, "manager").await;
        assert_eq!(
            runner(
                &db,
                &renewed,
                json!({"action":"reply","turn_id":id,"response":"old generation"})
            )
            .await
            .status(),
            StatusCode::CONFLICT
        );
        // Simulates restored rows from another process boot.
        sqlx::query("UPDATE group_agent_bridge SET boot_id='old-boot' WHERE group_id=?")
            .bind(group)
            .execute(db.write())
            .await
            .unwrap();
        assert_eq!(
            runner(&db, &renewed, json!({"action":"claim"}))
                .await
                .status(),
            StatusCode::UNAUTHORIZED
        );
    }

    #[tokio::test]
    async fn pairing_expires_and_runner_cannot_use_human_auth_or_supply_scope() {
        let (_tmp, db, group, _, _) = fixture().await;
        let response = human(&db, group, "manager", json!({"action":"enroll"})).await;
        let pairing = data(&response)["pairing_token"]
            .as_str()
            .unwrap()
            .to_owned();
        sqlx::query("UPDATE group_agent_bridge SET expires_at=0 WHERE group_id=?")
            .bind(group)
            .execute(db.write())
            .await
            .unwrap();
        assert_eq!(
            runner(&db, &pairing, json!({"action":"pair"}))
                .await
                .status(),
            StatusCode::UNAUTHORIZED
        );
        let bearer = enroll(&db, group, "manager").await;
        let api = routes(db.clone()).recover(crate::auth::handle_rejection);
        let attempted_human = warp::test::request()
            .method("GET")
            .path(&format!("/group-agents/{group}"))
            .header("authorization", format!("Bearer {bearer}"))
            .reply(&api)
            .await;
        assert_eq!(attempted_human.status(), StatusCode::UNAUTHORIZED);
        let csrf = warp::test::request()
            .method("POST")
            .path(&format!("/group-agents/{group}"))
            .header("cookie", "authpad_session=fixture-manager")
            .json(&json!({"action":"revoke"}))
            .reply(&api)
            .await;
        assert!(!csrf.status().is_success());
        assert!(
            !runner(&db, &bearer, json!({"action":"claim","group_id":group+1}))
                .await
                .status()
                .is_success()
        );
        assert_eq!(
            human(
                &db,
                group,
                "manager",
                json!({"action":"ask","prompt":"x".repeat(MAX_PROMPT+1)})
            )
            .await
            .status(),
            StatusCode::BAD_REQUEST
        );
        sqlx::query("UPDATE group_agent_bridge SET expires_at=0 WHERE group_id=?")
            .bind(group)
            .execute(db.write())
            .await
            .unwrap();
        assert_eq!(
            runner(&db, &bearer, json!({"action":"claim"}))
                .await
                .status(),
            StatusCode::UNAUTHORIZED
        );
    }
    #[tokio::test]
    async fn concurrent_pair_and_claim_have_one_winner_and_group_delete_revokes() {
        let (_tmp, db, group, _, _) = fixture().await;
        let response = human(&db, group, "manager", json!({"action":"enroll"})).await;
        let pairing = data(&response)["pairing_token"]
            .as_str()
            .unwrap()
            .to_owned();
        let (a, b) = tokio::join!(
            runner(&db, &pairing, json!({"action":"pair"})),
            runner(&db, &pairing, json!({"action":"pair"})),
        );
        let (winner, loser) = if a.status() == StatusCode::OK {
            (a, b)
        } else {
            (b, a)
        };
        assert_eq!(winner.status(), StatusCode::OK);
        assert_eq!(loser.status(), StatusCode::UNAUTHORIZED);
        let token = data(&winner)["runner_token"].as_str().unwrap().to_owned();
        let id = ask(&db, group, "member", "one claim only").await;
        let (first, second) = tokio::join!(
            runner(&db, &token, json!({"action":"claim"})),
            runner(&db, &token, json!({"action":"claim"})),
        );
        assert_eq!(first.status(), StatusCode::OK);
        assert_eq!(second.status(), StatusCode::OK);
        let first = data(&first)["turn"].clone();
        let second = data(&second)["turn"].clone();
        assert_ne!(first.is_null(), second.is_null());
        assert_eq!(
            if first.is_null() {
                second["id"].clone()
            } else {
                first["id"].clone()
            },
            id
        );
        assert_eq!(
            human(&db, group, "member", json!({"action":"revoke"}))
                .await
                .status(),
            StatusCode::FORBIDDEN
        );
        db.delete_group(group).await.unwrap();
        assert_eq!(
            runner(
                &db,
                &token,
                json!({"action":"reply","turn_id":id,"response":"deleted group"})
            )
            .await
            .status(),
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            sqlx::query_scalar::<_, i64>(
                "SELECT COUNT(*) FROM group_agent_bridge WHERE group_id=?"
            )
            .bind(group)
            .fetch_one(db.read_only())
            .await
            .unwrap(),
            0
        );
        assert_eq!(
            sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM group_agent_turn WHERE group_id=?")
                .bind(group)
                .fetch_one(db.read_only())
                .await
                .unwrap(),
            0
        );
    }
    #[tokio::test]
    async fn imported_ids_never_reauthorize_old_sessions_or_cached_membership() {
        let (_tmp, db, group, _, member) = fixture().await;
        db.create_user_if_absent("fixture-root", "Root", "test-hash", "root", None)
            .await
            .unwrap();
        let manager = db.get_user_by_email("manager").await.unwrap().unwrap();
        let token = enroll(&db, group, "manager").await;
        let _ = ask(&db, group, "member", "old explicit request").await;
        assert!(db
            .get_session_user("fixture-manager", now_secs())
            .await
            .unwrap()
            .is_some());
        assert!(db
            .get_session_user("fixture-member", now_secs())
            .await
            .unwrap()
            .is_some());
        assert!(db.is_group_member(group, member).await.unwrap());
        let snapshot = db.export_snapshot().await.unwrap();
        let mut tables: Vec<(String, Vec<Value>)> = Database::MIGRATE_TABLES
            .iter()
            .map(|t| (t.to_string(), snapshot[*t].as_array().unwrap().clone()))
            .collect();
        // Restore the same numeric IDs but different membership. Old cookies
        // are cleared; prior cached membership must not grant this new user.
        let members = tables
            .iter_mut()
            .find(|(name, _)| name == "group_member")
            .unwrap();
        members
            .1
            .retain(|row| row["group_id"] != group || row["user_id"] != member);
        {
            let _gate = crate::access_gate().write().await;
            db.import_replace_all(&tables).await.unwrap();
        }
        assert_eq!(
            status(&db, group, "manager").await.status(),
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            human(&db, group, "manager", json!({"action":"enroll"}))
                .await
                .status(),
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            runner(&db, &token, json!({"action":"claim"}))
                .await
                .status(),
            StatusCode::UNAUTHORIZED
        );
        // Insert new synthetic session rows directly so the ordinary helper's
        // AuthCache wipe cannot mask stale membership in this regression.
        for (name, id) in [
            ("fixture-fresh-member", member),
            ("fixture-fresh-manager", manager.id),
        ] {
            sqlx::query("INSERT INTO session(token_digest,user_id,expires_at) VALUES(?,?,?)")
                .bind(crate::auth::session_token_digest(name))
                .bind(id)
                .bind(now_secs() + 3600)
                .execute(db.write())
                .await
                .unwrap();
        }
        assert_eq!(
            status(&db, group, "fresh-member").await.status(),
            StatusCode::FORBIDDEN
        );
        let fresh = status(&db, group, "fresh-manager").await;
        assert_eq!(fresh.status(), StatusCode::OK);
        assert_eq!(data(&fresh)["state"], "not_enrolled");
    }
}
