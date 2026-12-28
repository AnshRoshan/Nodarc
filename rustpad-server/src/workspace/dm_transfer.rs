//! One explicitly accepted human-to-human DM file transfer. The server only
//! holds bounded, ephemeral signaling metadata; file bytes use the browser
//! data channel. No third-party ICE service, federation, or storage API.
use super::{epk_header, err, now_secs, with_db};
use crate::{
    auth::{DatabaseBusy, Forbidden, Unauthorized, SESSION_COOKIE},
    crypto,
    database::Database,
};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, VecDeque},
    sync::Arc,
    time::Duration,
};
use tokio::{sync::Mutex, time::Instant};
use warp::{
    http::{header, HeaderValue, StatusCode},
    reply::Response,
    Filter, Rejection,
};

const CONSENT: &str = "direct-ip-v1";
const MAX_FILE: u64 = 16 * 1024 * 1024;
const MAX_BODY: u64 = 64 * 1024;
const INVITE_SECS: u64 = 60;
const TRANSFER_SECS: u64 = 300;
const HEARTBEAT_SECS: u64 = 15;
const MAX_TRANSFERS: usize = 64;
const MAX_INVITES: usize = 3;
const MAX_EVENTS: usize = 64;
const MAX_SIGNAL_BYTES: usize = 64 * 1024;
const MAX_SDP: usize = 16 * 1024;
const MAX_CANDIDATE: usize = 2 * 1024;

#[derive(Deserialize)]
struct Query {
    with: i64,
    org: Option<i64>,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
enum Action {
    Invite {
        name: String,
        size: u64,
        sha256: String,
        consent: String,
    },
    Accept {
        id: String,
        consent: String,
    },
    Decline {
        id: String,
    },
    Leave {
        id: String,
    },
    Poll {
        id: String,
        cursor: u32,
    },
    Signal {
        id: String,
        kind: Kind,
        payload: String,
    },
}

#[derive(Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum Kind {
    Offer,
    Answer,
    Candidate,
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
struct Pair {
    org: i64,
    low: i64,
    high: i64,
}

struct Context {
    actor: i64,
    peer: i64,
    key: Pair,
}

fn denied() -> Rejection {
    warp::reject::custom(Forbidden)
}
fn busy(e: anyhow::Error) -> Rejection {
    warp::reject::custom(DatabaseBusy(e))
}

#[derive(sqlx::FromRow)]
struct Actor {
    id: i64,
    role: String,
    org_id: Option<i64>,
}

async fn resolve_actor(db: &Database, cookie: &str) -> Result<Option<Actor>, Rejection> {
    // Read the live session and minimal identity at the database's clock.
    // Never accept cached identity or retain an account password/2FA field.
    sqlx::query_as(
        "SELECT u.id,u.role,u.org_id FROM session s JOIN users u ON u.id=s.user_id
         WHERE s.token_digest=? AND s.expires_at>CAST(strftime('%s','now') AS INTEGER)",
    )
    .bind(crate::auth::session_token_digest(cookie))
    .fetch_optional(db.read_only())
    .await
    .map_err(|e| busy(e.into()))
}

async fn current_member(db: &Database, org: i64, id: i64) -> Result<bool, Rejection> {
    let current = sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS(SELECT 1 FROM users WHERE id=? AND org_id=? AND role IN ('user','admin'))",
    )
    .bind(id)
    .bind(org)
    .fetch_one(db.read_only())
    .await
    .map_err(|e| busy(e.into()))?;
    Ok(current)
}

async fn context(
    db: &Database,
    cookie: &str,
    query: &Query,
    expected_viewer: Option<i64>,
) -> Result<Context, Rejection> {
    let user = resolve_actor(db, cookie)
        .await?
        .ok_or_else(|| warp::reject::custom(Unauthorized))?;
    // A mounted panel's viewer may be stale after another tab signs in.
    // The header is an expectation, never authentication or an override.
    if expected_viewer != Some(user.id) {
        return Err(denied());
    }
    // This preview is between two human members of the same assigned
    // organization. An owner/admin relationship cannot impersonate a peer.
    let org = user
        .org_id
        .filter(|_| matches!(user.role.as_str(), "user" | "admin"))
        .ok_or_else(denied)?;
    if query.org.is_some_and(|requested| requested != org)
        || query.with == user.id
        || db.get_org(org).await.map_err(busy)?.is_none()
        || !current_member(db, org, query.with).await?
    {
        return Err(denied());
    }
    Ok(Context {
        actor: user.id,
        peer: query.with,
        key: Pair {
            org,
            low: user.id.min(query.with),
            high: user.id.max(query.with),
        },
    })
}

fn random_id() -> String {
    let mut bytes = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut bytes);
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn lower_hex(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|v| v.is_ascii_digit() || (b'a'..=b'f').contains(&v))
}

fn safe_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 255
        && name.trim() == name
        && !matches!(name, "." | "..")
        && !name.chars().any(|c| {
            c.is_control()
                || matches!(c, '/' | '\\' | '\u{00ad}' | '\u{061c}' |
        '\u{180e}' | '\u{200b}'..='\u{200f}' | '\u{2028}'..='\u{202e}' |
        '\u{2060}'..='\u{206f}' | '\u{feff}' | '\u{fff9}'..='\u{fffb}')
        })
}

fn host_candidate(value: &str) -> bool {
    if !value.starts_with("candidate:")
        || value.len() > MAX_CANDIDATE
        || value.chars().any(char::is_control)
    {
        return false;
    }
    let mut words = value.split_ascii_whitespace();
    while let Some(word) = words.next() {
        if word == "typ" {
            return words.next() == Some("host");
        }
    }
    false
}

fn valid_sdp(value: &str) -> bool {
    if value.len() > MAX_SDP
        || value
            .chars()
            .any(|c| c.is_control() && !matches!(c, '\r' | '\n' | '\t'))
        || !(value.starts_with("v=0\r\n") || value.starts_with("v=0\n"))
    {
        return false;
    }
    let mut count = 0;
    for line in value.lines() {
        // Do not permit alternative casing of media/candidate declarations
        // that could be interpreted differently by another SDP parser.
        let lower = line.to_ascii_lowercase();
        if (lower.starts_with("m=") && !line.starts_with("m="))
            || (lower.starts_with("a=candidate:") && !line.starts_with("a=candidate:"))
        {
            return false;
        }
        if let Some(media) = line.strip_prefix("m=") {
            // One data-channel section only, never audio/video or other
            // media from the client. The browser still validates the SDP.
            if media.split_ascii_whitespace().next() != Some("application") {
                return false;
            }
            count += 1;
        }
        if let Some(candidate) = line.strip_prefix("a=candidate:") {
            if !host_candidate(&format!("candidate:{candidate}")) {
                return false;
            }
        }
    }
    count == 1
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Candidate {
    candidate: String,
    sdp_mid: Option<String>,
    sdp_m_line_index: Option<u16>,
    username_fragment: Option<String>,
}

fn valid_signal(kind: Kind, payload: &str) -> bool {
    match kind {
        Kind::Offer | Kind::Answer => valid_sdp(payload),
        Kind::Candidate => {
            if payload.len() > MAX_CANDIDATE {
                return false;
            }
            serde_json::from_str::<Candidate>(payload)
                .ok()
                .is_some_and(|c| {
                    host_candidate(&c.candidate)
                        && (c.sdp_mid.is_some() || c.sdp_m_line_index.is_some())
                        && c.sdp_mid.as_deref().is_none_or(|v| {
                            !v.is_empty() && v.len() <= 64 && !v.chars().any(char::is_control)
                        })
                        && c.sdp_m_line_index.is_none_or(|v| v == 0)
                        && c.username_fragment
                            .as_deref()
                            .is_none_or(|v| v.len() <= 256 && !v.chars().any(char::is_control))
                })
        }
    }
}

#[derive(Clone, Serialize)]
struct Event {
    seq: u32,
    kind: Kind,
    payload: String,
}

#[derive(Default)]
struct Mailbox {
    queue: VecDeque<Event>,
    bytes: usize,
    emitted: u32,
    acknowledged: u32,
    delivered: u32,
}

impl Mailbox {
    fn push(&mut self, kind: Kind, payload: String) -> bool {
        if self.emitted as usize >= MAX_EVENTS
            || self.queue.len() >= MAX_EVENTS
            || self.bytes + payload.len() > MAX_SIGNAL_BYTES
        {
            return false;
        }
        self.emitted += 1;
        self.bytes += payload.len();
        self.queue.push_back(Event {
            seq: self.emitted,
            kind,
            payload,
        });
        true
    }
    fn poll(&mut self, cursor: u32) -> Option<(Vec<Event>, u32)> {
        if cursor < self.acknowledged || cursor > self.delivered {
            return None;
        }
        while self.queue.front().is_some_and(|e| e.seq <= cursor) {
            if let Some(event) = self.queue.pop_front() {
                self.bytes -= event.payload.len();
            }
        }
        self.acknowledged = cursor;
        let latest = self.queue.back().map_or(cursor, |e| e.seq);
        self.delivered = self.delivered.max(latest);
        Some((self.queue.iter().cloned().collect(), latest))
    }
}

struct Transfer {
    id: String,
    sender: i64,
    receiver: i64,
    // Live session cookies are held only here, in process memory, for a short
    // transfer lifetime. They are never returned, persisted, or logged. The
    // receiver is not bound to a device until a human accepts.
    sender_cookie: String,
    receiver_cookie: Option<String>,
    name: String,
    size: u64,
    sha256: String,
    expires: Instant,
    expires_at: i64,
    sender_seen: Instant,
    receiver_seen: Instant,
    offer_sent: bool,
    answer_sent: bool,
    to_sender: Mailbox,
    to_receiver: Mailbox,
}

impl Transfer {
    fn accepted(&self) -> bool {
        self.receiver_cookie.is_some()
    }
    fn sender_is(&self, actor: i64) -> bool {
        self.sender == actor
    }
    fn bound(&self, actor: i64, cookie: &str) -> bool {
        if self.sender == actor {
            return self.sender_cookie == cookie;
        }
        self.receiver == actor && self.receiver_cookie.as_deref().is_none_or(|v| v == cookie)
    }
    fn alive(&self, now: Instant) -> bool {
        now < self.expires
            && (!self.accepted()
                || (now.saturating_duration_since(self.sender_seen)
                    < Duration::from_secs(HEARTBEAT_SECS)
                    && now.saturating_duration_since(self.receiver_seen)
                        < Duration::from_secs(HEARTBEAT_SECS)))
    }
    async fn live_scope(&self, db: &Database, org: i64) -> Result<bool, Rejection> {
        let sender = resolve_actor(db, &self.sender_cookie).await?;
        if !sender.is_some_and(|u| {
            u.id == self.sender
                && u.org_id == Some(org)
                && matches!(u.role.as_str(), "user" | "admin")
        }) {
            return Ok(false);
        }
        if !current_member(db, org, self.receiver).await? {
            return Ok(false);
        }
        if let Some(cookie) = &self.receiver_cookie {
            let receiver = resolve_actor(db, cookie).await?;
            if !receiver.is_some_and(|u| {
                u.id == self.receiver
                    && u.org_id == Some(org)
                    && matches!(u.role.as_str(), "user" | "admin")
            }) {
                return Ok(false);
            }
        }
        Ok(true)
    }
    fn view(&self, actor: i64, events: Vec<Event>, cursor: u32) -> Value {
        json!({"transfer":{
            "id":&self.id,
            "role":if self.sender_is(actor) {"sender"} else {"receiver"},
            "state":if self.accepted() {"accepted"} else {"offered"},
            "name":&self.name,"size":self.size,"sha256":&self.sha256,
            "expires_at":self.expires_at,"events":events,"next_cursor":cursor,
        }})
    }
    fn accept(&mut self, cookie: String) {
        let now = Instant::now();
        self.receiver_cookie = Some(cookie);
        self.sender_seen = now;
        self.receiver_seen = now;
        self.expires = now + Duration::from_secs(TRANSFER_SECS);
        self.expires_at = now_secs() + TRANSFER_SECS as i64;
    }
    fn poll(&mut self, actor: i64, cursor: u32) -> Option<Value> {
        if !self.accepted() {
            return (cursor == 0).then(|| self.view(actor, vec![], 0));
        }
        let now = Instant::now();
        let (events, cursor) = if self.sender_is(actor) {
            let result = self.to_sender.poll(cursor)?;
            self.sender_seen = now;
            result
        } else {
            let result = self.to_receiver.poll(cursor)?;
            self.receiver_seen = now;
            result
        };
        Some(self.view(actor, events, cursor))
    }
    fn signal(&mut self, actor: i64, kind: Kind, payload: String) -> bool {
        if !self.accepted() || !valid_signal(kind, &payload) {
            return false;
        }
        let sender = self.sender_is(actor);
        match kind {
            Kind::Offer if sender && !self.offer_sent => {
                if !self.to_receiver.push(kind, payload) {
                    return false;
                }
                self.offer_sent = true;
                true
            }
            Kind::Answer if !sender && self.offer_sent && !self.answer_sent => {
                if !self.to_sender.push(kind, payload) {
                    return false;
                }
                self.answer_sent = true;
                true
            }
            Kind::Candidate if sender && self.offer_sent => self.to_receiver.push(kind, payload),
            Kind::Candidate if !sender && self.answer_sent => self.to_sender.push(kind, payload),
            _ => false,
        }
    }
}

type Registry = Arc<Mutex<HashMap<Pair, Transfer>>>;

fn prune(registry: &mut HashMap<Pair, Transfer>) {
    let now = Instant::now();
    registry.retain(|_, transfer| transfer.alive(now));
}

async fn refresh_pair(
    registry: &mut HashMap<Pair, Transfer>,
    db: &Database,
    key: Pair,
) -> Result<(), Rejection> {
    prune(registry);
    if let Some(existing) = registry.get(&key) {
        if !existing.live_scope(db, key.org).await? || !existing.alive(Instant::now()) {
            registry.remove(&key);
        }
    }
    Ok(())
}

fn private(mut response: Response) -> Response {
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}
fn response(epk: &Option<String>, data: Value) -> Response {
    private(crypto::seal_reply(epk, &data))
}
fn conflict() -> Response {
    private(err(
        StatusCode::CONFLICT,
        "transfer no longer available or action out of order",
    ))
}
fn invalid() -> Response {
    private(err(
        StatusCode::BAD_REQUEST,
        "invalid direct transfer request",
    ))
}
fn empty(epk: &Option<String>) -> Response {
    response(epk, json!({"transfer":null}))
}

async fn status(
    query: Query,
    cookie: Option<String>,
    db: Database,
    registry: Registry,
    expected_viewer: Option<i64>,
    epk: Option<String>,
) -> Result<Response, Rejection> {
    let cookie = cookie.ok_or_else(|| warp::reject::custom(Unauthorized))?;
    // Wait on the bounded mailbox before taking the shared authorization gate;
    // queued polling requests must not strand account changes behind readers.
    let mut registry = registry.lock().await;
    let _access = crate::access_gate().read().await;
    let ctx = context(&db, &cookie, &query, expected_viewer).await?;
    refresh_pair(&mut registry, &db, ctx.key).await?;
    Ok(match registry.get(&ctx.key) {
        Some(transfer) if transfer.bound(ctx.actor, &cookie) => {
            response(&epk, transfer.view(ctx.actor, vec![], 0))
        }
        _ => empty(&epk),
    })
}

async fn mutate(
    query: Query,
    cookie: Option<String>,
    db: Database,
    registry: Registry,
    expected_viewer: Option<i64>,
    epk: Option<String>,
    marker: String,
    body: bytes::Bytes,
) -> Result<Response, Rejection> {
    if marker != "1" {
        return Err(denied());
    }
    let cookie = cookie.ok_or_else(|| warp::reject::custom(Unauthorized))?;
    let mut registry = registry.lock().await;
    let _access = crate::access_gate().read().await;
    let ctx = context(&db, &cookie, &query, expected_viewer).await?;
    // Do not derive an ECDH key or decode a client-supplied envelope for an
    // unauthenticated or out-of-scope request.
    let Some(action) = crypto::open_request(&epk, &body)
        .and_then(|raw| serde_json::from_slice::<Action>(&raw).ok())
    else {
        return Ok(invalid());
    };
    refresh_pair(&mut registry, &db, ctx.key).await?;

    match action {
        Action::Invite {
            name,
            size,
            sha256,
            consent,
        } => {
            if consent != CONSENT
                || !safe_name(&name)
                || size == 0
                || size > MAX_FILE
                || !lower_hex(&sha256)
            {
                return Ok(invalid());
            }
            if registry.contains_key(&ctx.key)
                || registry.len() >= MAX_TRANSFERS
                || registry.values().filter(|t| t.sender == ctx.actor).count() >= MAX_INVITES
            {
                return Ok(conflict());
            }
            let now = Instant::now();
            let transfer = Transfer {
                id: random_id(),
                sender: ctx.actor,
                receiver: ctx.peer,
                sender_cookie: cookie,
                receiver_cookie: None,
                name,
                size,
                sha256,
                expires: now + Duration::from_secs(INVITE_SECS),
                expires_at: now_secs() + INVITE_SECS as i64,
                sender_seen: now,
                receiver_seen: now,
                offer_sent: false,
                answer_sent: false,
                to_sender: Mailbox::default(),
                to_receiver: Mailbox::default(),
            };
            let visible = transfer.view(ctx.actor, vec![], 0);
            registry.insert(ctx.key, transfer);
            Ok(response(&epk, visible))
        }
        Action::Accept { id, consent } => {
            if consent != CONSENT || !lower_hex(&id) {
                return Ok(invalid());
            }
            if registry.values().any(|t| {
                t.accepted()
                    && [t.sender, t.receiver]
                        .iter()
                        .any(|u| *u == ctx.actor || *u == ctx.peer)
            }) {
                return Ok(conflict());
            }
            let Some(transfer) = registry.get_mut(&ctx.key) else {
                return Ok(conflict());
            };
            if transfer.id != id || transfer.receiver != ctx.actor || transfer.accepted() {
                return Ok(conflict());
            }
            transfer.accept(cookie);
            Ok(response(&epk, transfer.view(ctx.actor, vec![], 0)))
        }
        Action::Decline { id } => {
            let Some(transfer) = registry.get(&ctx.key) else {
                return Ok(conflict());
            };
            if transfer.id != id || transfer.receiver != ctx.actor || transfer.accepted() {
                return Ok(conflict());
            }
            registry.remove(&ctx.key);
            Ok(empty(&epk))
        }
        Action::Leave { id } => {
            let Some(transfer) = registry.get(&ctx.key) else {
                return Ok(conflict());
            };
            if transfer.id != id || !transfer.bound(ctx.actor, &cookie) {
                return Ok(conflict());
            }
            registry.remove(&ctx.key);
            Ok(empty(&epk))
        }
        Action::Poll { id, cursor } => {
            let Some(transfer) = registry.get_mut(&ctx.key) else {
                return Ok(conflict());
            };
            if transfer.id != id || !transfer.bound(ctx.actor, &cookie) {
                return Ok(conflict());
            }
            Ok(match transfer.poll(ctx.actor, cursor) {
                Some(data) => response(&epk, data),
                None => conflict(),
            })
        }
        Action::Signal { id, kind, payload } => {
            let Some(transfer) = registry.get_mut(&ctx.key) else {
                return Ok(conflict());
            };
            if transfer.id != id
                || !transfer.bound(ctx.actor, &cookie)
                || !transfer.signal(ctx.actor, kind, payload)
            {
                return Ok(conflict());
            }
            Ok(response(&epk, json!({"ok":true})))
        }
    }
}

pub(super) fn routes(
    db: Database,
) -> impl Filter<Extract = (Response,), Error = Rejection> + Clone {
    let registry: Registry = Default::default();
    // Drop expired cookie/metadata/ICE rows even when no browser polls. Use a
    // weak reference so test/server route lifetimes own their registry.
    let weak = Arc::downgrade(&registry);
    if let Ok(handle) = tokio::runtime::Handle::try_current() {
        handle.spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_secs(2));
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                interval.tick().await;
                let Some(registry) = weak.upgrade() else {
                    break;
                };
                let mut guard = registry.lock().await;
                prune(&mut guard);
            }
        });
    }
    with_registry(db, registry)
}

fn with_registry(
    db: Database,
    registry: Registry,
) -> impl Filter<Extract = (Response,), Error = Rejection> + Clone {
    let registry_filter = warp::any().map(move || registry.clone());
    let get = warp::path!("dm-transfer")
        .and(warp::get())
        .and(warp::query::<Query>())
        .and(warp::cookie::optional(SESSION_COOKIE))
        .and(with_db(db.clone()))
        .and(registry_filter.clone())
        .and(warp::header::optional::<i64>("x-cortex-transfer-viewer"))
        .and(epk_header())
        .and_then(status);
    let post = warp::path!("dm-transfer")
        .and(warp::post())
        .and(warp::query::<Query>())
        .and(warp::cookie::optional(SESSION_COOKIE))
        .and(with_db(db))
        .and(registry_filter)
        .and(warp::header::optional::<i64>("x-cortex-transfer-viewer"))
        .and(epk_header())
        .and(warp::header::<String>("x-cortex-transfer-action"))
        .and(warp::body::content_length_limit(MAX_BODY))
        .and(warp::body::bytes())
        .and_then(mutate);
    get.or(post).unify().boxed()
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn fixture() -> (tempfile::NamedTempFile, Database, i64, i64, i64, i64, i64) {
        let tmp = tempfile::NamedTempFile::new().unwrap();
        let db = Database::new(&format!("sqlite://{}", tmp.path().display()))
            .await
            .unwrap();
        db.create_user_if_absent("owner", "Owner", "hash", "root", None)
            .await
            .unwrap();
        let org = db.create_org("Example", "example", 1).await.unwrap().id;
        let outside = db.create_org("Other", "other", 1).await.unwrap().id;
        let mut ids = Vec::new();
        for (name, assigned) in [
            ("alice", org),
            ("bob", org),
            ("carol", org),
            ("foreign", outside),
        ] {
            db.create_user_if_absent(name, name, "hash", "user", Some(assigned))
                .await
                .unwrap();
            let id = db.get_user_by_email(name).await.unwrap().unwrap().id;
            ids.push(id);
            db.create_session(&format!("fixture-{name}"), id, now_secs() + 3600)
                .await
                .unwrap();
        }
        db.create_session("fixture-bob-other-device", ids[1], now_secs() + 3600)
            .await
            .unwrap();
        (tmp, db, org, ids[0], ids[1], ids[2], ids[3])
    }

    macro_rules! read {
        ($api:expr, $token:expr, $viewer:expr, $peer:expr, $org:expr) => {
            warp::test::request()
                .path(&format!("/dm-transfer?with={}&org={}", $peer, $org))
                .header("cookie", format!("authpad_session={}", $token))
                .header("x-cortex-transfer-viewer", $viewer.to_string())
                .reply(&$api)
                .await
        };
    }
    macro_rules! post {
        ($api:expr, $token:expr, $viewer:expr, $peer:expr, $org:expr, $body:expr) => {
            warp::test::request()
                .method("POST")
                .path(&format!("/dm-transfer?with={}&org={}", $peer, $org))
                .header("cookie", format!("authpad_session={}", $token))
                .header("x-cortex-transfer-viewer", $viewer.to_string())
                .header("x-cortex-transfer-action", "1")
                .json(&$body)
                .reply(&$api)
                .await
        };
    }
    fn value(response: &warp::http::Response<bytes::Bytes>) -> Value {
        assert_eq!(response.status(), StatusCode::OK, "{:?}", response.body());
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
        serde_json::from_slice(response.body()).unwrap()
    }
    fn invite() -> Value {
        json!({"action":"invite","name":"example.txt","size":16,"sha256":"a".repeat(64),"consent":CONSENT})
    }
    fn description() -> &'static str {
        "v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n"
    }
    fn signal(id: &str, kind: &str, payload: &str) -> Value {
        json!({"action":"signal","id":id,"kind":kind,"payload":payload})
    }
    fn poll(id: &str, cursor: u32) -> Value {
        json!({"action":"poll","id":id,"cursor":cursor})
    }
    fn candidate(kind: &str) -> String {
        json!({"candidate":format!("candidate:1 1 udp 1 local-fixture.local 9 typ {kind}"),
               "sdpMid":"0","sdpMLineIndex":0,"usernameFragment":"fixture"})
        .to_string()
    }

    #[tokio::test]
    async fn transfer_requests_require_the_displayed_viewer_to_match_the_live_session() {
        let (_tmp, db, org, alice, bob, carol, _) = fixture().await;
        let registry: Registry = Default::default();
        let api = with_registry(db, registry.clone()).recover(crate::auth::handle_rejection);

        // An absent or stale viewer expectation cannot create a transfer.
        let missing = warp::test::request()
            .method("POST")
            .path(&format!("/dm-transfer?with={alice}&org={org}"))
            .header("cookie", "authpad_session=fixture-bob")
            .header("x-cortex-transfer-action", "1")
            .json(&invite())
            .reply(&api)
            .await;
        assert_eq!(missing.status(), StatusCode::FORBIDDEN);
        let malformed = warp::test::request()
            .method("POST")
            .path(&format!("/dm-transfer?with={alice}&org={org}"))
            .header("cookie", "authpad_session=fixture-bob")
            .header("x-cortex-transfer-action", "1")
            .header("x-cortex-transfer-viewer", "invalid")
            .json(&invite())
            .reply(&api)
            .await;
        assert!(!malformed.status().is_success());
        assert_eq!(
            post!(api, "fixture-bob", carol, alice, org, invite()).status(),
            StatusCode::FORBIDDEN
        );
        assert!(registry.lock().await.is_empty());

        let offered = value(&post!(api, "fixture-alice", alice, bob, org, invite()));
        let id = offered["transfer"]["id"].as_str().unwrap();
        let correct = value(&read!(api, "fixture-bob", bob, alice, org));
        assert_eq!(correct["transfer"]["state"], "offered");
        let missing = warp::test::request()
            .path(&format!("/dm-transfer?with={alice}&org={org}"))
            .header("cookie", "authpad_session=fixture-bob")
            .reply(&api)
            .await;
        assert_eq!(missing.status(), StatusCode::FORBIDDEN);
        let malformed = warp::test::request()
            .path(&format!("/dm-transfer?with={alice}&org={org}"))
            .header("cookie", "authpad_session=fixture-bob")
            .header("x-cortex-transfer-viewer", "invalid")
            .reply(&api)
            .await;
        assert!(!malformed.status().is_success());
        assert_eq!(
            read!(api, "fixture-bob", carol, alice, org).status(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            post!(
                api,
                "fixture-bob",
                carol,
                alice,
                org,
                json!({"action":"accept","id":id,"consent":CONSENT})
            )
            .status(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            value(&read!(api, "fixture-bob", bob, alice, org))["transfer"]["state"],
            "offered"
        );
        assert_eq!(
            value(&post!(
                api,
                "fixture-bob",
                bob,
                alice,
                org,
                json!({"action":"accept","id":id,"consent":CONSENT})
            ))["transfer"]["state"],
            "accepted"
        );
    }

    #[tokio::test]
    async fn only_explicitly_accepted_current_dm_endpoints_can_exchange_ordered_signals() {
        let (_tmp, db, org, alice, bob, carol, foreign) = fixture().await;
        let api = super::super::routes(db, Default::default(), Default::default(), None)
            .recover(crate::auth::handle_rejection);
        assert!(value(&read!(api, "fixture-alice", alice, bob, org))["transfer"].is_null());
        assert_eq!(
            read!(api, "fixture-alice", alice, foreign, org).status(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            read!(api, "fixture-alice", alice, alice, org).status(),
            StatusCode::FORBIDDEN
        );

        let mut invalid_invite = invite();
        invalid_invite["consent"] = json!("not-approved");
        assert_eq!(
            post!(api, "fixture-alice", alice, bob, org, invalid_invite).status(),
            StatusCode::BAD_REQUEST
        );
        let offered = value(&post!(api, "fixture-alice", alice, bob, org, invite()));
        let id = offered["transfer"]["id"].as_str().unwrap();
        assert!(lower_hex(id));
        assert_eq!(offered["transfer"]["role"], "sender");
        assert_eq!(offered["transfer"]["state"], "offered");
        assert_eq!(offered["transfer"]["events"], json!([]));
        assert_eq!(
            post!(api, "fixture-alice", alice, bob, org, invite()).status(),
            StatusCode::CONFLICT
        );
        let incoming = value(&read!(api, "fixture-bob", bob, alice, org));
        assert_eq!(incoming["transfer"]["role"], "receiver");
        assert_eq!(incoming["transfer"]["name"], "example.txt");
        assert_eq!(incoming["transfer"]["events"], json!([]));
        assert!(value(&read!(api, "fixture-carol", carol, alice, org))["transfer"].is_null());
        assert_eq!(
            post!(
                api,
                "fixture-carol",
                carol,
                alice,
                org,
                json!({"action":"accept","id":id,"consent":CONSENT})
            )
            .status(),
            StatusCode::CONFLICT
        );
        assert_eq!(
            post!(
                api,
                "fixture-alice",
                alice,
                bob,
                org,
                signal(id, "offer", description())
            )
            .status(),
            StatusCode::CONFLICT
        );
        assert_eq!(
            post!(
                api,
                "fixture-bob",
                bob,
                alice,
                org,
                json!({"action":"accept","id":id,"consent":"not-approved"})
            )
            .status(),
            StatusCode::BAD_REQUEST
        );

        let accepted = value(&post!(
            api,
            "fixture-bob",
            bob,
            alice,
            org,
            json!({"action":"accept","id":id,"consent":CONSENT})
        ));
        assert_eq!(accepted["transfer"]["state"], "accepted");
        assert_eq!(accepted["transfer"]["events"], json!([]));
        assert!(
            value(&read!(api, "fixture-bob-other-device", bob, alice, org))["transfer"].is_null()
        );
        assert_eq!(
            post!(api, "fixture-bob-other-device", bob, alice, org, poll(id, 0)).status(),
            StatusCode::CONFLICT
        );
        assert_eq!(
            post!(
                api,
                "fixture-bob",
                bob,
                alice,
                org,
                signal(id, "answer", description())
            )
            .status(),
            StatusCode::CONFLICT
        );
        assert_eq!(
            post!(
                api,
                "fixture-alice",
                alice,
                bob,
                org,
                signal(id, "candidate", &candidate("host"))
            )
            .status(),
            StatusCode::CONFLICT
        );
        assert_eq!(
            post!(
                api,
                "fixture-alice",
                alice,
                bob,
                org,
                signal(id, "offer", "v=0\r\nm=audio 9 RTP/AVP 0\r\n")
            )
            .status(),
            StatusCode::CONFLICT
        );
        assert_eq!(
            value(&post!(
                api,
                "fixture-alice",
                alice,
                bob,
                org,
                signal(id, "offer", description())
            ))["ok"],
            true
        );
        assert_eq!(
            post!(
                api,
                "fixture-alice",
                alice,
                bob,
                org,
                signal(id, "offer", description())
            )
            .status(),
            StatusCode::CONFLICT
        );
        let receiver = value(&post!(api, "fixture-bob", bob, alice, org, poll(id, 0)));
        assert_eq!(
            receiver["transfer"]["events"],
            json!([{"seq":1,"kind":"offer","payload":description()}])
        );
        assert_eq!(receiver["transfer"]["next_cursor"], 1);
        assert_eq!(
            post!(api, "fixture-bob", bob, alice, org, poll(id, 2)).status(),
            StatusCode::CONFLICT
        );
        // An unacknowledged poll may be repeated; acknowledged messages may
        // not reappear, and old cursors cannot rewind the mailbox.
        assert_eq!(
            value(&post!(api, "fixture-bob", bob, alice, org, poll(id, 0)))["transfer"]["events"],
            receiver["transfer"]["events"]
        );
        assert_eq!(
            value(&post!(api, "fixture-bob", bob, alice, org, poll(id, 1)))["transfer"]["events"],
            json!([])
        );
        assert_eq!(
            post!(api, "fixture-bob", bob, alice, org, poll(id, 0)).status(),
            StatusCode::CONFLICT
        );

        assert_eq!(
            value(&post!(
                api,
                "fixture-bob",
                bob,
                alice,
                org,
                signal(id, "answer", description())
            ))["ok"],
            true
        );
        assert_eq!(
            post!(
                api,
                "fixture-bob",
                bob,
                alice,
                org,
                signal(id, "candidate", &candidate("relay"))
            )
            .status(),
            StatusCode::CONFLICT
        );
        assert_eq!(
            value(&post!(
                api,
                "fixture-bob",
                bob,
                alice,
                org,
                signal(id, "candidate", &candidate("host"))
            ))["ok"],
            true
        );
        let outgoing = value(&post!(api, "fixture-alice", alice, bob, org, poll(id, 0)));
        assert_eq!(outgoing["transfer"]["events"].as_array().unwrap().len(), 2);
        assert_eq!(outgoing["transfer"]["events"][0]["kind"], "answer");
        assert_eq!(outgoing["transfer"]["events"][1]["kind"], "candidate");
        assert_eq!(outgoing["transfer"]["next_cursor"], 2);
        assert!(value(&read!(api, "fixture-bob", bob, carol, org))["transfer"].is_null());
        assert!(value(&post!(
            api,
            "fixture-bob",
            bob,
            alice,
            org,
            json!({"action":"leave","id":id})
        ))["transfer"]
            .is_null());
        assert!(value(&read!(api, "fixture-alice", alice, bob, org))["transfer"].is_null());
        assert_eq!(
            post!(
                api,
                "fixture-alice",
                alice,
                bob,
                org,
                signal(id, "candidate", &candidate("host"))
            )
            .status(),
            StatusCode::CONFLICT
        );
    }

    #[tokio::test]
    async fn session_revocation_restore_and_expiry_discard_previous_transfer_generations() {
        let (_tmp, db, org, alice, bob, _, _) = fixture().await;
        let snapshot = db.export_snapshot().await.unwrap();
        assert!(!snapshot.contains_key("dm_transfer"));
        let tables: Vec<_> = Database::MIGRATE_TABLES
            .iter()
            .map(|name| {
                (
                    name.to_string(),
                    snapshot[*name].as_array().unwrap().clone(),
                )
            })
            .collect();
        let registry: Registry = Default::default();
        let api =
            with_registry(db.clone(), registry.clone()).recover(crate::auth::handle_rejection);
        let offered = value(&post!(api, "fixture-alice", alice, bob, org, invite()));
        let id = offered["transfer"]["id"].as_str().unwrap();
        value(&post!(
            api,
            "fixture-bob",
            bob,
            alice,
            org,
            json!({"action":"accept","id":id,"consent":CONSENT})
        ));
        value(&post!(
            api,
            "fixture-alice",
            alice,
            bob,
            org,
            signal(id, "offer", description())
        ));
        db.delete_session("fixture-alice").await.unwrap();
        assert_eq!(
            post!(api, "fixture-alice", alice, bob, org, poll(id, 0)).status(),
            StatusCode::UNAUTHORIZED
        );
        assert!(value(&read!(api, "fixture-bob", bob, alice, org))["transfer"].is_null());
        assert_eq!(
            post!(api, "fixture-bob", bob, alice, org, poll(id, 0)).status(),
            StatusCode::CONFLICT
        );

        db.create_session("fixture-alice-new", alice, now_secs() + 3600)
            .await
            .unwrap();
        let second = value(&post!(api, "fixture-alice-new", alice, bob, org, invite()));
        let id2 = second["transfer"]["id"].as_str().unwrap();
        assert_ne!(id, id2);
        value(&post!(
            api,
            "fixture-bob",
            bob,
            alice,
            org,
            json!({"action":"accept","id":id2,"consent":CONSENT})
        ));
        db.import_replace_all(&tables).await.unwrap();
        db.create_session("fixture-restored-alice", alice, now_secs() + 3600)
            .await
            .unwrap();
        db.create_session("fixture-restored-bob", bob, now_secs() + 3600)
            .await
            .unwrap();
        assert!(value(&read!(api, "fixture-restored-bob", bob, alice, org))["transfer"].is_null());
        assert_eq!(
            post!(
                api,
                "fixture-restored-alice",
                alice,
                bob,
                org,
                signal(id2, "offer", description())
            )
            .status(),
            StatusCode::CONFLICT
        );

        value(&post!(api, "fixture-restored-alice", alice, bob, org, invite()));
        {
            let mut registry = registry.lock().await;
            registry.values_mut().next().unwrap().expires = Instant::now();
        }
        assert!(value(&read!(api, "fixture-restored-bob", bob, alice, org))["transfer"].is_null());
        let last = value(&post!(api, "fixture-restored-alice", alice, bob, org, invite()));
        let id3 = last["transfer"]["id"].as_str().unwrap();
        value(&post!(
            api,
            "fixture-restored-bob",
            bob,
            alice,
            org,
            json!({"action":"accept","id":id3,"consent":CONSENT})
        ));
        {
            let mut registry = registry.lock().await;
            registry.values_mut().next().unwrap().sender_seen =
                Instant::now() - Duration::from_secs(HEARTBEAT_SECS);
        }
        assert!(value(&read!(api, "fixture-restored-bob", bob, alice, org))["transfer"].is_null());
    }

    #[test]
    fn metadata_signal_and_mailbox_limits_are_fail_closed() {
        assert!(safe_name("example.txt"));
        for invalid in [
            "",
            " ",
            "..",
            "../file",
            "a\\b",
            "a\u{0000}",
            "a\u{202e}b",
            "file ",
        ] {
            assert!(!safe_name(invalid));
        }
        assert!(!safe_name(&"界".repeat(86)));
        assert!(valid_signal(Kind::Offer, description()));
        assert!(!valid_signal(
            Kind::Offer,
            "v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\nm=video 9 RTP/AVP 0\r\n"
        ));
        assert!(!valid_signal(
            Kind::Offer,
            &format!(
                "{}a=candidate:1 1 udp 1 relay-fixture.local 9 typ relay\r\n",
                description()
            )
        ));
        assert!(valid_signal(Kind::Candidate, &candidate("host")));
        assert!(!valid_signal(Kind::Candidate, &candidate("srflx")));
        assert!(!valid_signal(Kind::Candidate, "{}"));
        let mut mailbox = Mailbox::default();
        assert!(!mailbox.push(Kind::Offer, "x".repeat(MAX_SIGNAL_BYTES + 1)));
        for _ in 0..MAX_EVENTS {
            assert!(mailbox.push(Kind::Candidate, "fixture".into()));
        }
        assert!(!mailbox.push(Kind::Candidate, "fixture".into()));
        assert!(mailbox.poll(1).is_none());
        let (events, cursor) = mailbox.poll(0).unwrap();
        assert_eq!(events.len(), MAX_EVENTS);
        assert_eq!(cursor, MAX_EVENTS as u32);
        assert!(mailbox.poll(cursor).unwrap().0.is_empty());
        assert!(mailbox.poll(cursor - 1).is_none());
        assert!(
            !mailbox.push(Kind::Candidate, "fixture".into()),
            "lifetime bound survives ack"
        );
    }
}
