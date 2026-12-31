//! Org / workspace / file / chat routes.
//!
//! Access model: a user may act within their assigned org; the root owner may
//! act within any org (passing `?org=<id>`). Any org member can create and open
//! every workspace in their org. Chat is scoped to a group or a DM, and so are
//! the images pasted into it.

mod agents;
mod blob_save;
mod chat_history;
mod chat_replies;
mod chat_search;
mod chat_wire;
mod dm_transfer;
mod file_links;
mod group_audience;
mod group_pins;
mod group_views;
mod group_purpose;
mod polls;
mod chat_attachments;
mod workspace_ownership;
mod reactions;
mod reaction_pages;
mod file_reads;

use std::collections::HashMap;
use std::convert::Infallible;
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use bytes::Buf;
use futures::TryStreamExt;
use log::warn;
use rand::RngCore;
use serde::Deserialize;
use serde_json::json;
use warp::multipart::{FormData, Part};
use warp::{http::StatusCode, hyper::Body, reply::Reply, Filter, Rejection};

use crate::auth::{with_auth, DatabaseBusy, Forbidden, Unauthorized, SESSION_COOKIE};
use crate::crypto;
use crate::database::{ChatMessage, Database, FileRow, Group, ImportedFile, ReactionView, User, Workspace, MAX_DISTINCT_REACTIONS};
use crate::databases::Databases;
use crate::{current_document, evict_all_boards, evict_boards, evict_documents, flush_and_evict, LiveBoards, LiveDocs};

/// Filter extracting the client's ECDH public key header (present when the
/// client encrypts the payload).
fn epk_header() -> impl Filter<Extract = (Option<String>,), Error = Rejection> + Clone {
    warp::header::optional::<String>("x-cortex-epk")
}

/// Ephemeral "who is typing" state. In-memory only (single process): scope
/// string -> user_id -> last-typed unix time. ponytail: a process-global mutex
/// is plenty for one container; move to Redis only if this ever runs multi-node.
fn typing_state() -> &'static Mutex<HashMap<String, HashMap<i64, i64>>> {
    static S: OnceLock<Mutex<HashMap<String, HashMap<i64, i64>>>> = OnceLock::new();
    S.get_or_init(|| Mutex::new(HashMap::new()))
}

/// A typist counts as "typing" for this many seconds after their last keystroke.
const TYPING_TTL: i64 = 6;

fn mark_typing(scope: String, user_id: i64, now: i64) {
    typing_state()
        .lock()
        .unwrap()
        .entry(scope)
        .or_default()
        .insert(user_id, now);
}

/// Who (other than `exclude`) is currently typing in `scope`; also prunes stale entries.
fn who_typing(scope: &str, exclude: i64, now: i64) -> Vec<i64> {
    let mut g = typing_state().lock().unwrap();
    match g.get_mut(scope) {
        Some(m) => {
            m.retain(|_, t| now - *t < TYPING_TTL);
            m.keys().copied().filter(|&id| id != exclude).collect()
        }
        None => Vec::new(),
    }
}

/// Canonical scope key for a 1:1 conversation (order-independent).
fn dm_scope(a: i64, b: i64) -> String {
    let (lo, hi) = if a < b { (a, b) } else { (b, a) };
    format!("dm:{lo}:{hi}")
}

/// Serialize messages to JSON, folding each message's reactions in under a
/// `reactions` key. Kept out of the SQL struct because sqlx can't decode a
/// computed Vec field.
fn attach_reactions(
    messages: Vec<ChatMessage>,
    mut reactions: HashMap<i64, Vec<ReactionView>>,
) -> Vec<serde_json::Value> {
    messages
        .into_iter()
        .map(|m| {
            let r = reactions.remove(&m.id).unwrap_or_default();
            let mut v = serde_json::to_value(&m).unwrap_or_else(|_| json!({}));
            // Legacy messages retain every reaction; overflow is the count
            // above the current distinct-addition budget, not hidden rows.
            v["reaction_overflow"] = json!(r.len().saturating_sub(MAX_DISTINCT_REACTIONS as usize));
            v["reactions"] = json!(r);
            v
        })
        .collect()
}

fn now_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("time before epoch")
        .as_secs() as i64
}

fn random_doc_id() -> String {
    let mut bytes = [0u8; 16];
    rand::thread_rng().fill_bytes(&mut bytes);
    bytes.iter().map(|b| format!("{:02x}", b)).collect()
}

/// Normalize separators, but *reject* invalid segments rather than silently
/// removing `..` or empty parts (important for zip import and path conflicts).
fn clean_path(raw: &str) -> Option<String> {
    let path = raw.replace('\\', "/");
    if path.is_empty() || path.len() > 512 || path.starts_with('/') {
        return None;
    }
    if path.split('/').any(|part| {
        part.trim().is_empty()
            || part == "."
            || part == ".."
            || part.chars().any(char::is_control)
    }) {
        return None;
    }
    Some(path)
}

fn with_db(db: Database) -> impl Filter<Extract = (Database,), Error = Infallible> + Clone {
    warp::any().map(move || db.clone())
}

fn with_databases(
    databases: Option<Databases>,
) -> impl Filter<Extract = (Option<Databases>,), Error = Infallible> + Clone {
    warp::any().map(move || databases.clone())
}

fn with_docs(live: LiveDocs) -> impl Filter<Extract = (LiveDocs,), Error = Infallible> + Clone {
    warp::any().map(move || live.clone())
}

fn with_boards(boards: LiveBoards) -> impl Filter<Extract = (LiveBoards,), Error = Infallible> + Clone {
    warp::any().map(move || boards.clone())
}

fn err(status: StatusCode, msg: &str) -> warp::reply::Response {
    warp::reply::with_status(warp::reply::json(&json!({ "error": msg })), status).into_response()
}

/// The org a request acts within: the user's own org, or (for root) `?org=`.
fn acting_org(user: &User, q: &OrgQuery) -> Option<i64> {
    if user.role == "root" {
        q.org
    } else {
        user.org_id
    }
}

/// The visibility rule shared by workspaces and their groups.
/// root bypasses everything; a regular member sees org-scope groups,
/// their own personal groups, and group-scope groups they belong to.
fn scope_ok(scope: &str, created_by: i64, me: i64, is_member: bool) -> bool {
    match scope {
        "org" => true,
        "personal" => created_by == me,
        "group" => is_member,
        _ => false,
    }
}

/// Resolve a workspace the user may access, else reject with Forbidden.
/// Visibility comes from the workspace's group.
// A request may have authenticated *before* waiting for the access write
// gate. Re-read its role/org after acquiring it: a concurrent demotion or
// org move must take effect before this request changes protected content.
async fn current_actor(db: &Database, user: &User) -> Result<User, Rejection> {
    db.admin_target(user.id).await.ok().flatten()
        .ok_or_else(|| warp::reject::custom(Forbidden))
}

async fn ensure_ws(db: &Database, user: &User, ws_id: i64) -> Result<Workspace, Rejection> {
    match db.get_workspace(ws_id).await.ok().flatten() {
        Some(ws) if user.role == "root" => Ok(ws),
        Some(ws) => {
            let group = db.get_group(ws.group_id).await.ok().flatten();
            match group {
                Some(g) if user.org_id == Some(g.org_id) => {
                    // Org admins manage everything in their org (they can already
                    // manage the group itself, clear its chat and delete it);
                    // other members are bound by the group's scope.
                    if user.role == "admin" {
                        return Ok(ws);
                    }
                    let member = g.scope == "group"
                        && db.is_group_member(g.id, user.id).await.unwrap_or(false);
                    if scope_ok(&g.scope, g.created_by, user.id, member) {
                        Ok(ws)
                    } else {
                        Err(warp::reject::custom(Forbidden))
                    }
                }
                _ => Err(warp::reject::custom(Forbidden)),
            }
        }
        _ => Err(warp::reject::custom(Forbidden)),
    }
}

// Membership management reads the actual live session *after* taking the
// access gate. An earlier cookie lookup can become stale when an owner
// restores a whole instance (numeric user/group IDs are reused) or revokes a
// login. Do not pass a cached User into these sensitive lifecycle routes.
async fn membership_actor(db: &Database, session: Option<String>) -> Result<User, Rejection> {
    let token = session.ok_or_else(|| warp::reject::custom(Unauthorized))?;
    db.fresh_session_user(&token, now_secs()).await
        .map_err(|e| warp::reject::custom(DatabaseBusy(e)))?
        .ok_or_else(|| warp::reject::custom(Unauthorized))
}

// The early auth snapshot is only admission to reading a bounded chat
// body. The actual original cookie and membership must still be current
// after waiting for that stream and the shared access gate.
async fn streamed_chat_actor(
    db: &Database, admitted: &User, session: Option<String>,
) -> Result<User, Rejection> {
    let current = membership_actor(db, session).await?;
    if current.id != admitted.id || current.email != admitted.email ||
        current.role != admitted.role || current.org_id != admitted.org_id {
        return Err(warp::reject::custom(Unauthorized));
    }
    Ok(current)
}

async fn enrolled(db: &Database, group_id: i64, user_id: i64) -> Result<bool, Rejection> {
    // Fresh membership, not a cache answer left by a previous read. The
    // caller holds the shared access gate while checking and acting on it.
    sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS(SELECT 1 FROM group_member WHERE group_id=? AND user_id=?)",
    )
    .bind(group_id)
    .bind(user_id)
    .fetch_one(db.read_only())
    .await
    .map_err(|e| warp::reject::custom(DatabaseBusy(e.into())))
}

async fn membership_group(db: &Database, user: &User, group_id: i64) -> Result<Group, Rejection> {
    let group = db.get_group(group_id).await
        .map_err(|e| warp::reject::custom(DatabaseBusy(e)))?
        .ok_or_else(|| warp::reject::custom(Forbidden))?;
    if user.role == "root" {
        return Ok(group);
    }
    if user.org_id != Some(group.org_id) {
        return Err(warp::reject::custom(Forbidden));
    }
    if user.role == "admin" {
        return Ok(group);
    }
    let member = if group.scope == "group" { enrolled(db, group.id,user.id).await? } else { false };
    if scope_ok(&group.scope, group.created_by, user.id, member) {
        Ok(group)
    } else {
        Err(warp::reject::custom(Forbidden))
    }
}

fn manages_group(user: &User, group: &Group) -> bool {
    // Call only after membership_group: org administrators have authority
    // only within their own org. Workspace creators are not group managers.
    user.role == "root" || user.role == "admin" || group.created_by == user.id
}

/// Resolve a group the user may access (chat routes are keyed by group).
async fn ensure_group(db: &Database, user: &User, group_id: i64) -> Result<Group, Rejection> {
    match db.get_group(group_id).await.ok().flatten() {
        Some(g) if user.role == "root" => Ok(g),
        Some(g) if user.org_id == Some(g.org_id) => {
            // Same rule as workspaces: org admins manage every group in
            // their org; other members are bound by the group's scope.
            if user.role == "admin" {
                return Ok(g);
            }
            let member = g.scope == "group"
                && db.is_group_member(g.id, user.id).await.unwrap_or(false);
            if scope_ok(&g.scope, g.created_by, user.id, member) {
                Ok(g)
            } else {
                Err(warp::reject::custom(Forbidden))
            }
        }
        _ => Err(warp::reject::custom(Forbidden)),
    }
}

/// Revoke existing text and whiteboard sockets before membership or scope
/// changes; checking only the initial WebSocket handshake is insufficient.
async fn disconnect_group(
    db: &Database, live: &LiveDocs, boards: &LiveBoards, group_id: i64,
) -> Result<(), warp::reply::Response> {
    let ids = db.group_doc_ids(group_id).await.map_err(|e| {
        warn!("disconnect_group docs: {e}");
        err(StatusCode::INTERNAL_SERVER_ERROR, "could not save live edits")
    })?;
    flush_and_evict(live, db, &ids).await.map_err(|e| {
        warn!("disconnect_group flush: {e}");
        err(StatusCode::INTERNAL_SERVER_ERROR, "could not save live edits")
    })?;
    let files = db.group_file_ids(group_id).await.map_err(|e| {
        warn!("disconnect_group files: {e}");
        err(StatusCode::INTERNAL_SERVER_ERROR, "could not close board editors")
    })?;
    evict_boards(boards, &files);
    Ok(())
}

/// The owner of a group may manage it: the group's creator or a root/org admin.
async fn group_owner(db: &Database, user: &User, group_id: i64) -> bool {
    user.role == "root"
        || user.role == "admin"
        || db
            .get_group(group_id)
            .await
            .ok()
            .flatten()
            .map(|g| g.created_by == user.id)
            .unwrap_or(false)
}

/// Destructive workspace operations are restricted to its creator or a group
/// manager (not every editor in a shared group).
async fn workspace_manager(db: &Database, user: &User, ws: &Workspace) -> bool {
    user.role == "root"
        || user.role == "admin"
        || ws.created_by == user.id
        || group_owner(db, user, ws.group_id).await
}

#[derive(Deserialize, Default)]
struct OrgQuery {
    org: Option<i64>,
}

#[derive(Deserialize)]
struct WsUpload {
    workspace_id: i64,
}

#[derive(Deserialize)]
struct CreateWorkspace {
    name: String,
    #[serde(default)]
    scope: Option<String>,
}

/// Create a workspace (file project) inside an existing group.
#[derive(Deserialize)]
struct CreateWsInGroup {
    name: String,
}

#[derive(Deserialize)]
struct MemberReq {
    user_id: i64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct OwnershipTransferReq {
    user_id: i64,
    expected_owner_id: i64,
}

#[derive(Deserialize)]
struct RenameReq {
    name: String,
}

#[derive(Deserialize)]
struct CreateFile {
    workspace_id: i64,
    path: String,
}

#[derive(Deserialize)]
struct MoveFile {
    path: String,
}

#[derive(Deserialize)]
struct FileTransfer {
    target_workspace_id: i64,
    mode: String,
    #[serde(default)]
    on_conflict: Option<String>,
    items: Vec<TransferItem>,
}

#[derive(Deserialize)]
struct TransferItem {
    id: i64,
    path: String,
}

#[derive(Deserialize)]
struct FileBatch {
    ids: Vec<i64>,
}

#[derive(Deserialize)]
struct MergeWs {
    target_workspace_id: i64,
}

#[derive(Deserialize)]
struct GroupMove {
    group_id: i64,
}

#[derive(Deserialize)]
struct ChatPost {
    body: String,
}

#[derive(Deserialize)]
struct EditBody {
    body: String,
}

#[derive(Deserialize)]
struct ChatQuery {
    group_id: i64,
}

#[derive(Deserialize)]
struct DmQuery {
    with: i64,
    #[serde(default)]
    org: Option<i64>,
}

#[derive(Deserialize, Default)]
struct OverviewReq {
    #[serde(default)]
    group_id: Option<i64>,
    #[serde(default)]
    org: Option<i64>,
    /// Per-group read markers, keyed by group id.
    #[serde(default)]
    group_read: Option<HashMap<i64, i64>>,
    #[serde(default)]
    dm_read: HashMap<i64, i64>,
}

/// Trim a message body to a short one-line preview for the sidebar.
fn preview(body: &str) -> String {
    let s = body.trim().replace('\n', " ");
    if s.chars().count() > 140 {
        s.chars().take(140).collect::<String>() + "…"
    } else {
        s
    }
}

/// The org a DM acts within: the user's own, or (for root) `?org=`.
fn dm_org(user: &User, q: &DmQuery) -> Option<i64> {
    if user.role == "root" {
        q.org
    } else {
        user.org_id
    }
}

/// Org, workspace, file, and chat HTTP routes.
pub(crate) fn routes(db: Database, live: LiveDocs, boards: LiveBoards, databases: Option<Databases>) -> impl Filter<Extract = (impl Reply,), Error = Rejection> + Clone {
    let agent_routes = agents::routes(db.clone());
    let poll_routes = polls::routes(db.clone());
    let history_routes = chat_history::routes(db.clone());
    let reply_routes = chat_replies::routes(db.clone());
    let search_routes = chat_search::routes(db.clone());
    let transfer_routes = dm_transfer::routes(db.clone());
    let file_link_routes = file_links::routes(db.clone());
    let audience_routes = group_audience::routes(db.clone());
    let pin_routes = group_pins::routes(db.clone());
    let view_routes = group_views::routes(db.clone());
    let purpose_routes = group_purpose::routes(db.clone());
    let reaction_page_routes = reaction_pages::routes(db.clone());
    let workspace_ownership_routes = workspace_ownership::routes(db.clone());
    let get_org = warp::path!("org")
        .and(warp::get())
        .and(with_auth(db.clone()))
        .and(with_db(db.clone()))
        .and(warp::query::<OrgQuery>())
        .and_then(get_org);

    // Groups are the top-level container: create / view / rename / delete,
    // manage members, and create workspaces (file projects) inside a group.
    let create_group_r = warp::path!("groups")
        .and(warp::post())
        .and(with_auth(db.clone()))
        .and(with_db(db.clone()))
        .and(warp::query::<OrgQuery>())
        .and(warp::body::json())
        .and_then(create_group);

    let get_group_r = warp::path!("groups" / i64)
        .and(warp::get())
        .and(warp::cookie::optional::<String>(SESSION_COOKIE))
        .and(with_db(db.clone()))
        .and_then(get_group);

    let rename_group_r = warp::path!("groups" / i64)
        .and(warp::put())
        .and(with_auth(db.clone()))
        .and(with_db(db.clone()))
        .and(warp::body::json())
        .and_then(rename_group);

    let delete_group_r = warp::path!("groups" / i64)
        .and(warp::delete())
        .and(with_auth(db.clone()))
        .and(with_db(db.clone()))
        .and(with_docs(live.clone()))
        .and(with_boards(boards.clone()))
        .and_then(delete_group);

    let add_member = warp::path!("groups" / i64 / "members")
        .and(warp::post())
        .and(warp::cookie::optional::<String>(SESSION_COOKIE))
        .and(with_db(db.clone()))
        .and(warp::body::json())
        .and_then(add_member);

    let remove_member = warp::path!("groups" / i64 / "members" / i64)
        .and(warp::delete())
        .and(warp::cookie::optional::<String>(SESSION_COOKIE))
        .and(with_db(db.clone()))
        .and(with_docs(live.clone()))
        .and(with_boards(boards.clone()))
        .and_then(remove_member);

    let transfer_owner = warp::path!("groups" / i64 / "owner")
        .and(warp::post())
        .and(warp::cookie::optional::<String>(SESSION_COOKIE))
        .and(with_db(db.clone()))
        .and(warp::header::<String>("x-cortex-membership-action"))
        .and(warp::body::content_length_limit(4096))
        .and(warp::body::json())
        .and_then(transfer_owner);

    let leave_group = warp::path!("groups" / i64 / "leave")
        .and(warp::post())
        .and(warp::cookie::optional::<String>(SESSION_COOKIE))
        .and(with_db(db.clone()))
        .and(with_docs(live.clone()))
        .and(with_boards(boards.clone()))
        .and(warp::header::<String>("x-cortex-membership-action"))
        .and_then(leave_group);

    let create_ws_in_group = warp::path!("groups" / i64 / "workspaces")
        .and(warp::post())
        .and(with_auth(db.clone()))
        .and(with_db(db.clone()))
        .and(warp::body::json())
        .and_then(create_ws_in_group);

    let get_ws = warp::path!("workspaces" / i64)
        .and(warp::get())
        .and(warp::cookie::optional::<String>(SESSION_COOKIE))
        .and(with_db(db.clone()))
        .and_then(get_workspace);

    let rename_ws = warp::path!("workspaces" / i64)
        .and(warp::put())
        .and(with_auth(db.clone()))
        .and(with_db(db.clone()))
        .and(warp::body::json())
        .and_then(rename_workspace);

    let delete_ws = warp::path!("workspaces" / i64)
        .and(warp::delete())
        .and(with_auth(db.clone()))
        .and(with_db(db.clone()))
        .and(with_docs(live.clone()))
        .and(with_boards(boards.clone()))
        .and_then(delete_workspace);

    let merge_ws = warp::path!("workspaces" / i64 / "merge")
        .and(warp::post())
        .and(with_auth(db.clone()))
        .and(with_db(db.clone()))
        .and(with_docs(live.clone()))
        .and(with_boards(boards.clone()))
        .and(warp::body::json())
        .and_then(merge_workspace);

    let reparent_ws = warp::path!("workspaces" / i64 / "group")
        .and(warp::put())
        .and(with_auth(db.clone()))
        .and(with_db(db.clone()))
        .and(with_docs(live.clone()))
        .and(with_boards(boards.clone()))
        .and(warp::body::json())
        .and_then(reparent_workspace);

    let import_ws = warp::path!("workspaces" / i64 / "import")
        .and(warp::post())
        .and(warp::cookie::optional::<String>(SESSION_COOKIE))
        .and(with_db(db.clone()))
        .and_then(admit_workspace_ingress)
        .and(warp::body::content_length_limit(64 * 1024 * 1024))
        .and(warp::body::bytes())
        .and_then(import_workspace);

    let create_file = warp::path!("files")
        .and(warp::post())
        .and(with_auth(db.clone()))
        .and(with_db(db.clone()))
        .and(warp::body::json())
        .and_then(create_file);

    let upload = warp::path!("files" / "upload")
        .and(warp::post())
        .and(warp::query::<WsUpload>())
        .and(warp::cookie::optional::<String>(SESSION_COOKIE))
        .and(with_db(db.clone()))
        .and_then(admit_upload)
        .and(warp::multipart::form().max_length(32 * 1024 * 1024))
        .and_then(upload_file);

    let raw = warp::path!("files" / i64 / "raw")
        .and(warp::get())
        .and(warp::cookie::optional::<String>(SESSION_COOKIE))
        .and(with_db(db.clone()))
        .and(with_docs(live.clone()))
        .and_then(file_reads::raw);

    let download = warp::path!("files" / i64 / "download")
        .and(warp::get())
        .and(warp::cookie::optional::<String>(SESSION_COOKIE))
        .and(with_db(db.clone()))
        .and(with_docs(live.clone()))
        .and_then(file_reads::download);

    let export_ws = warp::path!("workspaces" / i64 / "export")
        .and(warp::get())
        .and(warp::cookie::optional::<String>(SESSION_COOKIE))
        .and(with_db(db.clone()))
        .and(with_docs(live.clone()))
        .and_then(file_reads::export);

    let archive_files = warp::path!("files" / "archive")
        .and(warp::post())
        .and(warp::cookie::optional::<String>(SESSION_COOKIE))
        .and(with_db(db.clone()))
        .and(with_docs(live.clone()))
        .and(warp::body::content_length_limit(128 * 1024))
        .and(warp::body::json())
        .and_then(file_reads::archive);

    // Solo-editor saves for oversized text files (no live OT session).
    let put_text = warp::path!("files" / i64 / "text")
        .and(warp::put())
        .and(with_auth(db.clone()))
        .and(warp::body::json())
        .and(with_db(db.clone()))
        .and(with_docs(live.clone()))
        .and_then(put_file_text);

    // Whiteboard scene saves: overwrite a binary file's stored blob.
    let put_blob = warp::path!("files" / i64 / "blob")
        .and(warp::put())
        .and(warp::cookie::optional::<String>(SESSION_COOKIE))
        .and(with_db(db.clone()))
        .and(warp::header::optional::<i64>("x-cortex-revision"))
        .and(warp::body::stream())
        .and_then(blob_save::save);

    let move_file = warp::path!("files" / i64)
        .and(warp::put())
        .and(with_auth(db.clone()))
        .and(with_db(db.clone()))
        .and(warp::body::json())
        .and_then(move_file);

    let delete_file = warp::path!("files" / i64)
        .and(warp::delete())
        .and(with_auth(db.clone()))
        .and(with_db(db.clone()))
        .and(with_docs(live.clone()))
        .and(with_boards(boards.clone()))
        .and_then(delete_file);

    let transfer_r = warp::path!("files" / "transfer")
        .and(warp::post())
        .and(with_auth(db.clone()))
        .and(with_db(db.clone()))
        .and(with_docs(live.clone()))
        .and(with_boards(boards.clone()))
        .and(warp::body::content_length_limit(4 * 1024 * 1024))
        .and(warp::body::json())
        .and_then(transfer_files);

    let delete_batch_r = warp::path!("files" / "delete-batch")
        .and(warp::post())
        .and(with_auth(db.clone()))
        .and(with_db(db.clone()))
        .and(with_docs(live.clone()))
        .and(with_boards(boards.clone()))
        .and(warp::body::content_length_limit(128 * 1024))
        .and(warp::body::json())
        .and_then(delete_file_batch);

    // Workspace group chat.
    let chat_overview_r = warp::path!("chat" / "overview")
        .and(warp::post())
        .and(warp::cookie::optional::<String>(SESSION_COOKIE))
        .and(with_db(db.clone()))
        .and(epk_header())
        .and(warp::body::bytes())
        .and_then(chat_overview);

    let get_chat_r = warp::path!("chat")
        .and(warp::get())
        .and(warp::cookie::optional::<String>(SESSION_COOKIE))
        .and(with_db(db.clone()))
        .and(warp::query::<ChatQuery>())
        .and(epk_header())
        .and(warp::header::optional::<String>("x-cortex-reaction-pages"))
        .and_then(get_chat);

    let post_chat_r = warp::path!("chat")
        .and(warp::post())
        .and(with_auth(db.clone()))
        .and(warp::cookie::optional::<String>(SESSION_COOKIE))
        .and(with_db(db.clone()))
        .and(warp::query::<ChatQuery>())
        .and(epk_header())
        .and(warp::header::optional::<u64>("content-length"))
        .and(warp::body::stream())
        .and_then(post_chat);

    let clear_chat_r = warp::path!("chat")
        .and(warp::delete())
        .and(with_auth(db.clone()))
        .and(with_db(db.clone()))
        .and(warp::query::<ChatQuery>())
        .and_then(clear_chat);

    // Org-wide 1:1 direct messages.
    let get_dm_r = warp::path!("dm")
        .and(warp::get())
        .and(warp::cookie::optional::<String>(SESSION_COOKIE))
        .and(with_db(db.clone()))
        .and(warp::query::<DmQuery>())
        .and(epk_header())
        .and(warp::header::optional::<String>("x-cortex-reaction-pages"))
        .and_then(get_dm);

    let post_dm_r = warp::path!("dm")
        .and(warp::post())
        .and(with_auth(db.clone()))
        .and(warp::cookie::optional::<String>(SESSION_COOKIE))
        .and(with_db(db.clone()))
        .and(warp::query::<DmQuery>())
        .and(epk_header())
        .and(warp::header::optional::<u64>("content-length"))
        .and(warp::body::stream())
        .and_then(post_dm);

    let clear_dm_r = warp::path!("dm")
        .and(warp::delete())
        .and(with_auth(db.clone()))
        .and(with_db(db.clone()))
        .and(warp::query::<DmQuery>())
        .and_then(clear_dm);

    // Per-message edit / delete (author-scoped). `chat / i64` vs `chat` keeps
    // these distinct from the "clear whole thread" routes above.
    let edit_chat_r = warp::path!("chat" / i64)
        .and(warp::patch())
        .and(with_auth(db.clone()))
        .and(warp::cookie::optional::<String>(SESSION_COOKIE))
        .and(with_db(db.clone()))
        .and(epk_header())
        .and(warp::header::optional::<u64>("content-length"))
        .and(warp::body::stream())
        .and_then(edit_chat);

    let delete_chat_msg_r = warp::path!("chat" / i64)
        .and(warp::delete())
        .and(with_auth(db.clone()))
        .and(with_db(db.clone()))
        .and_then(delete_chat_msg);

    let edit_dm_r = warp::path!("dm" / i64)
        .and(warp::patch())
        .and(with_auth(db.clone()))
        .and(warp::cookie::optional::<String>(SESSION_COOKIE))
        .and(with_db(db.clone()))
        .and(epk_header())
        .and(warp::header::optional::<u64>("content-length"))
        .and(warp::body::stream())
        .and_then(edit_dm);

    let delete_dm_msg_r = warp::path!("dm" / i64)
        .and(warp::delete())
        .and(with_auth(db.clone()))
        .and(with_db(db.clone()))
        .and_then(delete_dm_msg);

    // Typing pings ("chat"/"dm" + literal "typing" — distinct from the /{id} routes).
    let typing_chat_r = warp::path!("chat" / "typing")
        .and(warp::post())
        .and(with_auth(db.clone()))
        .and(with_db(db.clone()))
        .and(warp::query::<ChatQuery>())
        .and_then(typing_chat);

    let typing_dm_r = warp::path!("dm" / "typing")
        .and(warp::post())
        .and(with_auth(db.clone()))
        .and(with_db(db.clone()))
        .and(warp::query::<DmQuery>())
        .and_then(typing_dm);

    // Emoji reactions (toggle).
    let react_r = warp::path!("reaction")
        .and(warp::post())
        .and(warp::cookie::optional::<String>(SESSION_COOKIE))
        .and(with_db(db.clone()))
        .and(epk_header())
        .and(warp::header::optional::<String>("content-type"))
        .and(warp::body::content_length_limit(4096))
        .and(warp::body::bytes())
        .and_then(reactions::toggle);

    // Presence: GET the org roster's online state, POST a heartbeat.
    let presence_get_r = warp::path!("presence")
        .and(warp::get())
        .and(with_auth(db.clone()))
        .and(with_db(db.clone()))
        .and(warp::query::<OrgQuery>())
        .and_then(presence_get);

    let presence_ping_r = warp::path!("presence")
        .and(warp::post())
        .and(with_auth(db.clone()))
        .and(with_db(db.clone()))
        .and_then(presence_ping);

    let audit_r = warp::path!("audit")
        .and(warp::get())
        .and(with_auth(db.clone()))
        .and(with_db(db.clone()))
        .and_then(audit_log);

    let storage_r = warp::path!("admin" / "storage")
        .and(warp::get())
        .and(with_auth(db.clone()))
        .and(with_db(db.clone()))
        .and(with_databases(databases.clone()))
        .and_then(admin_storage);

    let compact_r = warp::path!("admin" / "compact")
        .and(warp::post())
        .and(with_auth(db.clone()))
        .and(with_db(db.clone()))
        .and_then(admin_compact);

    // Audit logging controls (root only). The log writes a row on every login
    // and nothing else ever removes those rows but the retention sweep, so on a
    // small single-file deployment stopping it is a capacity decision — the
    // owner has to be able to make one.
    let audit_get_r = warp::path!("admin" / "audit")
        .and(warp::get())
        .and(with_auth(db.clone()))
        .and(with_db(db.clone()))
        .and_then(admin_audit_get);

    let audit_set_r = warp::path!("admin" / "audit")
        .and(warp::post())
        .and(with_auth(db.clone()))
        .and(with_db(db.clone()))
        .and(warp::body::json())
        .and_then(admin_audit_set);

    let audit_clear_r = warp::path!("admin" / "audit")
        .and(warp::delete())
        .and(with_auth(db.clone()))
        .and(with_db(db.clone()))
        .and_then(admin_audit_clear);

    let audit_admin_r = audit_get_r.or(audit_set_r).or(audit_clear_r).boxed();

    // Whole-instance migration (root only): export every table + blobs as one
    // zip, or restore such a zip into this instance.
    let admin_export_all_r = warp::path!("admin" / "export-all")
        .and(warp::get())
        .and(with_auth(db.clone()))
        .and(with_db(db.clone()))
        .and_then(admin_export_all);

    let admin_import_all_r = warp::path!("admin" / "import-all")
        .and(warp::post())
        .and(with_auth(db.clone()))
        .and(warp::cookie::optional(SESSION_COOKIE))
        .and(warp::body::content_length_limit(256 * 1024 * 1024))
        .and(warp::body::bytes())
        .and(with_db(db.clone()))
        .and(with_docs(live.clone()))
        .and(with_boards(boards.clone()))
        .and_then(admin_import_all);

    // One organization's rows and content, in the same archive shape, for a
    // handover or a backup that must not carry the other tenants along.
    let admin_export_org_r = warp::path!("admin" / "export-org")
        .and(warp::get())
        .and(with_auth(db.clone()))
        .and(with_db(db.clone()))
        .and(warp::query::<OrgQuery>())
        .and_then(admin_export_org);

    // Boxed separately: the main chain sits right at the compiler's nesting
    // limit, so each additional route must erase its type before joining.
    let admin_all_r = admin_export_all_r
        .or(admin_import_all_r)
        .or(admin_export_org_r)
        .boxed();

    let attachment_routes = chat_attachments::routes(db.clone());

    // Box the two halves: warp's `.or()` builds a deeply-nested type, and past
    // ~two-dozen routes the compiler overflows resolving it (E0275). `.boxed()`
    // erases each half's type so the final combination stays shallow.
    let file_ops = transfer_r.or(delete_batch_r).or(archive_files).boxed();
    let ws_ops = merge_ws.or(reparent_ws).or(import_ws).boxed();
    let membership_ops = get_group_r
        .or(add_member).or(remove_member).or(transfer_owner).or(leave_group)
        .boxed();
    let workspace_routes = get_org
        .or(create_group_r)
        .or(membership_ops)
        .or(rename_group_r)
        .or(delete_group_r)
        .or(create_ws_in_group)
        .or(upload)
        .or(put_blob)
        .or(raw)
        .or(download)
        .or(export_ws)
        .or(get_ws)
        .or(rename_ws)
        .or(delete_ws)
        .or(create_file)
        .or(move_file)
        .or(put_text)
        .or(delete_file)
        .or(audit_r)
        .or(storage_r)
        .or(compact_r)
        .or(audit_admin_r)
        .or(admin_all_r)
        .or(file_ops)
        .or(ws_ops)
        .boxed();

    let chat_routes = chat_overview_r
        .or(get_chat_r)
        .or(post_chat_r)
        .or(clear_chat_r)
        .or(get_dm_r)
        .or(post_dm_r)
        .or(clear_dm_r)
        .or(edit_chat_r)
        .or(delete_chat_msg_r)
        .or(edit_dm_r)
        .or(delete_dm_msg_r)
        .or(typing_chat_r)
        .or(typing_dm_r)
        .or(react_r)
        .or(reaction_page_routes)
        .or(presence_get_r)
        .or(presence_ping_r)
        .or(attachment_routes)
        .boxed();

    workspace_routes.or(chat_routes).or(agent_routes).or(poll_routes).or(history_routes).or(transfer_routes).or(search_routes).or(file_link_routes).or(workspace_ownership_routes).or(reply_routes).or(audience_routes).or(pin_routes).or(purpose_routes).or(view_routes)
}

async fn get_org(user: User, db: Database, q: OrgQuery) -> Result<impl Reply, Rejection> {
    let is_owner = user.role == "root";
    let org_id = acting_org(&user, &q);
    let (org, groups, workspaces, members) = match org_id {
        Some(oid) => {
            // Give org members their own Personal group on first access. Root
            // enumerates orgs for transfer targets; don't create an unused
            // private group in every org just by inspecting it.
            if !is_owner {
                let existing = if user.role == "admin" {
                    db.list_groups(oid).await.unwrap_or_default()
                } else {
                    db.list_groups_for_user(oid, user.id).await.unwrap_or_default()
                };
                if !existing.iter().any(|g| g.scope == "personal" && g.created_by == user.id) {
                    let _ = db.create_group(oid, "Personal", user.id, now_secs(), "personal").await;
                }
            }
            let groups = if is_owner || user.role == "admin" {
                db.list_groups(oid).await.unwrap_or_default()
            } else {
                db.list_groups_for_user(oid, user.id)
                    .await
                    .unwrap_or_default()
            };
            // All workspaces inside the visible groups (so the sidebar can show
            // the group → workspace hierarchy in one round-trip).
            let mut workspaces = Vec::new();
            for g in &groups {
                workspaces.extend(db.list_workspaces(g.id).await.unwrap_or_default());
            }
            (
                db.get_org(oid).await.ok().flatten(),
                groups,
                workspaces,
                db.list_org_members(oid).await.unwrap_or_default(),
            )
        }
        None => (None, Vec::new(), Vec::new(), Vec::new()),
    };
    // Groups with their real member counts (group scope) so the sidebar can
    // show "N members" without an extra request per group.
    let mut groups_json = Vec::new();
    for g in groups {
        let mc = if g.scope == "group" {
            db.group_member_ids(g.id).await.unwrap_or_default().len() as i64
        } else {
            0
        };
        groups_json.push(json!({
            "id": g.id,
            "org_id": g.org_id,
            "name": g.name,
            "scope": g.scope,
            "created_by": g.created_by,
            "member_count": mc,
        }));
    }
    let groups = groups_json;
    Ok(warp::reply::json(&json!({
        "org": org,
        "groups": groups,
        "workspaces": workspaces,
        "members": members,
        "isOwner": is_owner,
    })))
}

async fn create_group(
    user: User,
    db: Database,
    q: OrgQuery,
    body: CreateWorkspace,
) -> Result<impl Reply, Rejection> {
    let _gate = crate::access_gate().write().await;
    let user = current_actor(&db, &user).await?;
    let org_id = match acting_org(&user, &q) {
        Some(o) => o,
        None => return Ok(err(StatusCode::FORBIDDEN, "you are not assigned to an org")),
    };
    let name = body.name.trim();
    if name.is_empty() {
        return Ok(err(StatusCode::BAD_REQUEST, "name cannot be empty"));
    }
    let scope = body.scope.unwrap_or_else(|| "group".to_string());
    if !["group", "personal"].contains(&scope.as_str()) {
        return Ok(err(StatusCode::BAD_REQUEST, "invalid scope"));
    }
    match db.create_group(org_id, name, user.id, now_secs(), &scope).await {
        Ok(g) => Ok(warp::reply::json(&json!({ "group": g })).into_response()),
        Err(_) => Ok(err(StatusCode::BAD_REQUEST, "could not create group")),
    }
}

async fn get_group(group_id: i64, session: Option<String>, db: Database) -> Result<impl Reply, Rejection> {
    let _gate = crate::access_gate().read().await;
    let user = membership_actor(&db, session).await?;
    let g = membership_group(&db, &user, group_id).await?;
    let workspaces = db.list_workspaces(g.id).await
        .map_err(|e| warp::reject::custom(DatabaseBusy(e)))?;
    let member_ids = if g.scope == "group" {
        db.group_member_ids(g.id).await
            .map_err(|e| warp::reject::custom(DatabaseBusy(e)))?
    } else {
        Vec::new()
    };
    Ok(warp::reply::json(
        &json!({ "group": g, "workspaces": workspaces, "member_ids": member_ids }),
    ))
}

async fn rename_group(
    group_id: i64,
    user: User,
    db: Database,
    body: RenameReq,
) -> Result<impl Reply, Rejection> {
    let _gate = crate::access_gate().write().await;
    let user = current_actor(&db, &user).await?;
    let g = ensure_group(&db, &user, group_id).await?;
    let name = body.name.trim();
    if name.is_empty() {
        return Ok(err(StatusCode::BAD_REQUEST, "name cannot be empty"));
    }
    if !group_owner(&db, &user, g.id).await {
        return Ok(err(StatusCode::FORBIDDEN, "only the group owner can rename"));
    }
    match db.rename_group(g.id, name).await {
        Ok(()) => Ok(warp::reply::json(&json!({ "ok": true })).into_response()),
        Err(e) => {
            warn!("rename_group {group_id}: {e}");
            Ok(err(StatusCode::INTERNAL_SERVER_ERROR, "could not rename group"))
        }
    }
}

async fn delete_group(
    group_id: i64,
    user: User,
    db: Database,
    live: LiveDocs,
    boards: LiveBoards,
) -> Result<impl Reply, Rejection> {
    let _gate = crate::access_gate().write().await;
    let user = current_actor(&db, &user).await?;
    let g = ensure_group(&db, &user, group_id).await?;
    if !group_owner(&db, &user, g.id).await {
        return Ok(err(StatusCode::FORBIDDEN, "only the group owner can delete"));
    }
    if let Err(response) = disconnect_group(&db, &live, &boards, g.id).await {
        return Ok(response);
    }
    match db.delete_group(g.id).await {
        Ok(ids) => {
            evict_documents(&live, &ids);
            Ok(warp::reply::json(&json!({ "ok": true })).into_response())
        }
        Err(e) => {
            warn!("delete_group {group_id}: {e}");
            Ok(err(StatusCode::INTERNAL_SERVER_ERROR, "could not delete group"))
        }
    }
}

async fn create_ws_in_group(
    group_id: i64,
    user: User,
    db: Database,
    body: CreateWsInGroup,
) -> Result<impl Reply, Rejection> {
    let _gate = crate::access_gate().write().await;
    let user = current_actor(&db, &user).await?;
    let g = ensure_group(&db, &user, group_id).await?;
    let name = body.name.trim();
    if name.is_empty() {
        return Ok(err(StatusCode::BAD_REQUEST, "name cannot be empty"));
    }
    match db.create_workspace(g.id, name, user.id, now_secs()).await {
        Ok(ws) => Ok(warp::reply::json(&json!({ "workspace": ws })).into_response()),
        Err(_) => Ok(err(StatusCode::BAD_REQUEST, "could not create workspace")),
    }
}

async fn get_workspace(ws_id: i64, session: Option<String>, db: Database) -> Result<impl Reply, Rejection> {
    let _gate = crate::access_gate().read().await;
    let user = membership_actor(&db, session).await?;
    let ws = db.get_workspace(ws_id).await
        .map_err(|e| warp::reject::custom(DatabaseBusy(e)))?
        .ok_or_else(|| warp::reject::custom(Forbidden))?;
    membership_group(&db, &user, ws.group_id).await?;
    let files = db.list_files(ws.id).await
        .map_err(|e| warp::reject::custom(DatabaseBusy(e)))?;
    Ok(warp::reply::json(
        &json!({ "workspace": ws, "files": files }),
    ))
}

async fn add_member(
    group_id: i64,
    session: Option<String>,
    db: Database,
    body: MemberReq,
) -> Result<impl Reply, Rejection> {
    let _gate = crate::access_gate().write().await;
    let user = membership_actor(&db, session).await?;
    let g = membership_group(&db, &user, group_id).await?;
    if g.scope != "group" {
        return Ok(err(StatusCode::BAD_REQUEST, "only group-scope groups have members"));
    }
    if !manages_group(&user, &g) {
        return Ok(err(StatusCode::FORBIDDEN, "only the group owner can manage members"));
    }
    // Never grant a user from another org access, even if the caller knows the id.
    if db.user_org(body.user_id).await.map_err(|e| warp::reject::custom(DatabaseBusy(e)))? != Some(g.org_id) {
        return Ok(err(StatusCode::BAD_REQUEST, "member must belong to this org"));
    }
    match db.add_group_member(g.id, body.user_id, "member").await {
        Ok(()) => Ok(warp::reply::json(&json!({ "ok": true })).into_response()),
        Err(e) => {
            warn!("add_group_member {}: {e}", g.id);
            Ok(err(StatusCode::INTERNAL_SERVER_ERROR, "could not add member"))
        }
    }
}

async fn remove_member(
    group_id: i64,
    user_id: i64,
    session: Option<String>,
    db: Database,
    live: LiveDocs,
    boards: LiveBoards,
) -> Result<impl Reply, Rejection> {
    let _gate = crate::access_gate().write().await;
    let user = membership_actor(&db, session).await?;
    let g = membership_group(&db, &user, group_id).await?;
    if g.scope != "group" {
        return Ok(err(StatusCode::BAD_REQUEST, "only group-scope groups have members"));
    }
    if !manages_group(&user, &g) {
        return Ok(err(StatusCode::FORBIDDEN, "only the group owner can manage members"));
    }
    if user_id == g.created_by {
        return Ok(err(StatusCode::CONFLICT, "transfer ownership before removing the owner"));
    }
    // Idempotent repeated removal must not disconnect the entire room again.
    if !enrolled(&db, g.id, user_id).await? {
        return Ok(warp::reply::json(&json!({ "ok": true })).into_response());
    }
    if let Err(response) = disconnect_group(&db, &live, &boards, g.id).await {
        return Ok(response);
    }
    match db.remove_group_member(g.id, user_id).await {
        Ok(()) => Ok(warp::reply::json(&json!({ "ok": true })).into_response()),
        Err(e) => {
            warn!("remove_group_member {}: {e}", g.id);
            Ok(err(StatusCode::INTERNAL_SERVER_ERROR, "could not remove member"))
        }
    }
}

async fn transfer_owner(
    group_id: i64,
    session: Option<String>,
    db: Database,
    marker: String,
    body: OwnershipTransferReq,
) -> Result<impl Reply, Rejection> {
    if marker != "1" { return Err(warp::reject::custom(Forbidden)); }
    let _gate = crate::access_gate().write().await;
    let user = membership_actor(&db, session).await?;
    let g = membership_group(&db, &user, group_id).await?;
    if g.scope != "group" {
        return Ok(err(StatusCode::BAD_REQUEST, "only shared groups support ownership transfer"));
    }
    if !manages_group(&user, &g) {
        return Ok(err(StatusCode::FORBIDDEN, "only the group owner or organization manager can transfer ownership"));
    }
    if body.expected_owner_id != g.created_by {
        return Ok(err(StatusCode::CONFLICT, "group ownership changed; refresh and confirm again"));
    }
    if body.user_id == g.created_by {
        return Ok(err(StatusCode::CONFLICT, "this member is already the group owner"));
    }
    if db.user_org(body.user_id).await.map_err(|e| warp::reject::custom(DatabaseBusy(e)))? != Some(g.org_id)
        || !enrolled(&db, g.id, body.user_id).await?
    {
        return Ok(err(StatusCode::CONFLICT, "new owner must be an existing member of this group and organization"));
    }
    match db.transfer_group_owner(g.id, body.expected_owner_id, body.user_id).await {
        Ok(true) => {
            let detail = format!("group_id={} previous_owner_id={} new_owner_id={}",g.id,g.created_by,body.user_id);
            let _ = db.audit(Some(g.org_id), Some(user.id), "transfer_group_owner", Some(&detail), now_secs()).await;
            Ok(warp::reply::json(&json!({"ok":true})).into_response())
        }
        Ok(false) => Ok(err(StatusCode::CONFLICT, "membership or ownership changed; refresh and confirm again")),
        Err(e) => {
            warn!("transfer_group_owner {}: {e}",g.id);
            Ok(err(StatusCode::INTERNAL_SERVER_ERROR, "could not transfer group ownership"))
        }
    }
}

async fn leave_group(
    group_id: i64,
    session: Option<String>,
    db: Database,
    live: LiveDocs,
    boards: LiveBoards,
    marker: String,
) -> Result<impl Reply, Rejection> {
    if marker != "1" { return Err(warp::reject::custom(Forbidden)); }
    let _gate = crate::access_gate().write().await;
    let user = membership_actor(&db, session).await?;
    let g = membership_group(&db, &user, group_id).await?;
    if g.scope != "group" {
        return Ok(err(StatusCode::BAD_REQUEST, "only shared groups can be left"));
    }
    // The creator must hand off first. Admin/root have independent organization
    // access, so leaving their member row would misleadingly suggest revocation.
    if user.id == g.created_by {
        return Ok(err(StatusCode::CONFLICT, "transfer ownership before leaving the group"));
    }
    if user.role != "user" {
        return Ok(err(StatusCode::CONFLICT, "organization managers retain group access and cannot leave it"));
    }
    if !enrolled(&db, g.id, user.id).await? {
        return Err(warp::reject::custom(Forbidden));
    }
    // Same disconnect + final snapshot path as a manager removing a member.
    // The access write gate prevents reconnection until membership commits.
    if let Err(response) = disconnect_group(&db, &live, &boards, g.id).await {
        return Ok(response);
    }
    match db.remove_group_member(g.id, user.id).await {
        Ok(()) => {
            let detail = format!("group_id={}",g.id);
            let _ = db.audit(Some(g.org_id), Some(user.id), "leave_group", Some(&detail), now_secs()).await;
            Ok(warp::reply::json(&json!({"ok":true})).into_response())
        }
        Err(e) => {
            warn!("leave_group {}: {e}",g.id);
            Ok(err(StatusCode::INTERNAL_SERVER_ERROR, "could not leave group"))
        }
    }
}

async fn rename_workspace(
    ws_id: i64,
    user: User,
    db: Database,
    body: RenameReq,
) -> Result<impl Reply, Rejection> {
    let _gate = crate::access_gate().write().await;
    let user = current_actor(&db, &user).await?;
    let ws = ensure_ws(&db, &user, ws_id).await?;
    let name = body.name.trim();
    if name.is_empty() {
        return Ok(err(StatusCode::BAD_REQUEST, "name cannot be empty"));
    }
    if !workspace_manager(&db, &user, &ws).await {
        return Ok(err(StatusCode::FORBIDDEN, "only a workspace manager can rename"));
    }
    match db.rename_workspace(ws.id, name).await {
        Ok(()) => Ok(warp::reply::json(&json!({ "ok": true })).into_response()),
        Err(e) => {
            warn!("rename_workspace {ws_id}: {e}");
            Ok(err(StatusCode::INTERNAL_SERVER_ERROR, "could not rename workspace"))
        }
    }
}

async fn delete_workspace(
    ws_id: i64,
    user: User,
    db: Database,
    live: LiveDocs,
    boards: LiveBoards,
) -> Result<impl Reply, Rejection> {
    let _gate = crate::access_gate().write().await;
    let user = current_actor(&db, &user).await?;
    let ws = ensure_ws(&db, &user, ws_id).await?;
    if !workspace_manager(&db, &user, &ws).await {
        return Ok(err(StatusCode::FORBIDDEN, "only a workspace manager can delete"));
    }
    let files = match db.workspace_file_ids(ws.id).await {
        Ok(ids) => ids,
        Err(_) => return Ok(err(StatusCode::INTERNAL_SERVER_ERROR, "could not list files")),
    };
    match db.delete_workspace(ws.id).await {
        Ok(ids) => {
            evict_documents(&live, &ids);
            evict_boards(&boards, &files);
            Ok(warp::reply::json(&json!({ "ok": true })).into_response())
        }
        Err(e) => {
            warn!("delete_workspace {ws_id}: {e}");
            Ok(err(StatusCode::INTERNAL_SERVER_ERROR, "could not delete workspace"))
        }
    }
}

/// Move a workspace between groups. All live OT editors are flushed and
/// disconnected first so membership changes take effect immediately.
async fn reparent_workspace(
    ws_id: i64,
    user: User,
    db: Database,
    live: LiveDocs,
    boards: LiveBoards,
    body: GroupMove,
) -> Result<impl Reply, Rejection> {
    let _gate = crate::access_gate().write().await;
    let user = current_actor(&db, &user).await?;
    let ws = ensure_ws(&db, &user, ws_id).await?;
    let target = ensure_group(&db, &user, body.group_id).await?;
    if !workspace_manager(&db, &user, &ws).await {
        return Ok(err(StatusCode::FORBIDDEN, "only a workspace manager can move it"));
    }
    if ws.group_id == target.id {
        return Ok(warp::reply::json(&json!({ "workspace": ws })).into_response());
    }
    let ids = match db.workspace_doc_ids(ws.id).await {
        Ok(ids) => ids,
        Err(e) => {
            warn!("reparent_workspace docs: {e}");
            return Ok(err(StatusCode::INTERNAL_SERVER_ERROR, "could not move workspace"));
        }
    };
    if let Err(e) = flush_and_evict(&live, &db, &ids).await {
        warn!("reparent_workspace flush: {e}");
        return Ok(err(StatusCode::INTERNAL_SERVER_ERROR, "could not save live edits"));
    }
    let files = match db.workspace_file_ids(ws.id).await {
        Ok(ids) => ids,
        Err(_) => return Ok(err(StatusCode::INTERNAL_SERVER_ERROR, "could not close board editors")),
    };
    evict_boards(&boards, &files);
    match db.move_workspace_to_group(&ws, target.id).await {
        Ok(updated) => {
            let _ = db.audit(Some(target.org_id), Some(user.id), "move_workspace", Some(&ws.name), now_secs()).await;
            Ok(warp::reply::json(&json!({ "workspace": updated })).into_response())
        }
        Err(e) => {
            warn!("reparent_workspace {ws_id}: {e}");
            Ok(err(StatusCode::CONFLICT, "could not move workspace"))
        }
    }
}

/// Merge all files into an existing workspace and remove the empty source.
/// Each conflicting file gets a numbered suffix, never an overwrite.
async fn merge_workspace(
    ws_id: i64,
    user: User,
    db: Database,
    live: LiveDocs,
    boards: LiveBoards,
    body: MergeWs,
) -> Result<impl Reply, Rejection> {
    if ws_id == body.target_workspace_id {
        return Ok(err(StatusCode::BAD_REQUEST, "choose a different destination"));
    }
    let _gate = crate::access_gate().write().await;
    let user = current_actor(&db, &user).await?;
    let source = ensure_ws(&db, &user, ws_id).await?;
    let target = ensure_ws(&db, &user, body.target_workspace_id).await?;
    if !workspace_manager(&db, &user, &source).await {
        return Ok(err(StatusCode::FORBIDDEN, "only a workspace manager can merge it"));
    }
    let ids = match db.workspace_doc_ids(ws_id).await {
        Ok(ids) => ids,
        Err(e) => {
            warn!("merge_workspace docs: {e}");
            return Ok(err(StatusCode::INTERNAL_SERVER_ERROR, "could not merge workspaces"));
        }
    };
    if let Err(e) = flush_and_evict(&live, &db, &ids).await {
        warn!("merge_workspace flush: {e}");
        return Ok(err(StatusCode::INTERNAL_SERVER_ERROR, "could not save live edits"));
    }
    let files = match db.workspace_file_ids(source.id).await {
        Ok(ids) => ids,
        Err(_) => return Ok(err(StatusCode::INTERNAL_SERVER_ERROR, "could not close board editors")),
    };
    evict_boards(&boards, &files);
    match db.merge_workspaces(source.id, target.id).await {
        Ok((moved, _)) => {
            let _ = db.audit(user.org_id, Some(user.id), "merge_workspaces", Some(&format!("{} → {} ({moved} files)", source.name, target.name)), now_secs()).await;
            Ok(warp::reply::json(&json!({ "ok": true, "moved": moved })).into_response())
        }
        Err(e) => {
            warn!("merge_workspace {ws_id}: {e}");
            Ok(err(StatusCode::CONFLICT, "merge failed; no files were moved"))
        }
    }
}

/// One atomic server-side copy/move, even for an entire folder. Every source
/// and the destination are checked individually. Copies use the latest OT
/// snapshot rather than the last periodic persistence tick.
async fn transfer_files(
    user: User,
    db: Database,
    live: LiveDocs,
    boards: LiveBoards,
    body: FileTransfer,
) -> Result<impl Reply, Rejection> {
    let copy = match body.mode.as_str() {
        "copy" => true,
        "move" => false,
        _ => return Ok(err(StatusCode::BAD_REQUEST, "mode must be copy or move")),
    };
    let rename_conflicts = match body.on_conflict.as_deref().unwrap_or("error") {
        "rename" => true,
        "error" => false,
        _ => return Ok(err(StatusCode::BAD_REQUEST, "invalid conflict policy")),
    };
    if body.items.is_empty() || body.items.len() > 5000 {
        return Ok(err(StatusCode::BAD_REQUEST, "select 1–5000 files"));
    }
    let _gate = crate::access_gate().write().await;
    let user = current_actor(&db, &user).await?;
    let target = ensure_ws(&db, &user, body.target_workspace_id).await?;
    let mut items = Vec::new(); // capped above; avoid user-sized reservations
    let mut snapshots = HashMap::new();
    let mut to_revoke = Vec::new();
    let mut boards_to_revoke = Vec::new();
    let mut size: i64 = 0;
    let mut incoming = body.items;
    incoming.sort_unstable_by_key(|item| item.id);
    let mut last_id = None;
    for item in incoming {
        if last_id == Some(item.id) {
            return Ok(err(StatusCode::BAD_REQUEST, "duplicate file id"));
        }
        last_id = Some(item.id);
        let path = match clean_path(&item.path) {
            Some(p) => p,
            None => return Ok(err(StatusCode::BAD_REQUEST, "invalid destination path")),
        };
        let file = match db.get_file(item.id).await {
            Ok(Some(f)) => f,
            Ok(None) => return Ok(err(StatusCode::NOT_FOUND, "source file not found")),
            Err(_) => return Ok(err(StatusCode::INTERNAL_SERVER_ERROR, "could not read source")),
        };
        let source = ensure_ws(&db, &user, file.workspace_id).await?;
        if copy && file.kind == "text" && live.contains_key(&file.doc_id) {
            match current_document(&live, &db, &file.doc_id).await {
                Ok(doc) => { snapshots.insert(file.doc_id.clone(), doc); }
                Err(_) => return Ok(err(StatusCode::INTERNAL_SERVER_ERROR, "could not read source")),
            }
        }
        if !copy && source.group_id != target.group_id {
            to_revoke.push(file.doc_id.clone());
            boards_to_revoke.push(file.id);
        }
        size += file.size;
        if copy && size > 256 * 1024 * 1024 {
            return Ok(err(StatusCode::PAYLOAD_TOO_LARGE, "copy exceeds 256 MB"));
        }
        items.push((item.id, path));
    }
    if let Err(e) = flush_and_evict(&live, &db, &to_revoke).await {
        warn!("transfer flush: {e}");
        return Ok(err(StatusCode::INTERNAL_SERVER_ERROR, "could not save live edits"));
    }
    evict_boards(&boards, &boards_to_revoke);
    match db.transfer_files(target.id, &items, copy, rename_conflicts, &snapshots, now_secs()).await {
        Ok(files) => {
            let _ = db.audit(user.org_id, Some(user.id), if copy { "copy_files" } else { "move_files" }, Some(&format!("{} file(s) → workspace {}", files.len(), target.id)), now_secs()).await;
            Ok(warp::reply::json(&json!({ "files": files })).into_response())
        }
        Err(e) => {
            warn!("transfer_files: {e}");
            Ok(err(StatusCode::CONFLICT, "transfer failed; no files were changed (check names and content)"))
        }
    }
}

/// Delete a folder/multi-selection in one transaction, rather than leaving a
/// half-deleted folder after one of hundreds of per-file requests fails.
async fn delete_file_batch(
    user: User,
    db: Database,
    live: LiveDocs,
    boards: LiveBoards,
    body: FileBatch,
) -> Result<impl Reply, Rejection> {
    if body.ids.is_empty() || body.ids.len() > 5000 {
        return Ok(err(StatusCode::BAD_REQUEST, "select 1–5000 files"));
    }
    let _gate = crate::access_gate().write().await;
    let user = current_actor(&db, &user).await?;
    for id in &body.ids {
        if !file_allowed(&db, &user, *id).await {
            return Err(warp::reject::custom(Forbidden));
        }
    }
    match db.delete_files(&body.ids).await {
        Ok(ids) => {
            evict_documents(&live, &ids);
            evict_boards(&boards, &body.ids);
            let _ = db.audit(user.org_id, Some(user.id), "delete_files", Some(&format!("{} file(s)", ids.len())), now_secs()).await;
            Ok(warp::reply::json(&json!({ "ok": true, "deleted": ids.len() })).into_response())
        }
        Err(e) => {
            warn!("delete_file_batch: {e}");
            Ok(err(StatusCode::CONFLICT, "delete failed; no files were removed"))
        }
    }
}

async fn create_file(user: User, db: Database, body: CreateFile) -> Result<impl Reply, Rejection> {
    ensure_ws(&db, &user, body.workspace_id).await?;
    let path = match clean_path(&body.path) {
        Some(p) => p,
        None => return Ok(err(StatusCode::BAD_REQUEST, "invalid file name")),
    };
    let doc_id = random_doc_id();
    // Whiteboards are a plan capability, and the file tree can start one here as
    // easily as an upload can, so both doors have to check.
    if path.to_ascii_lowercase().ends_with(".board") {
        if let Some(org) = user.org_id {
            let plan = crate::licence::plan_for(org, now_secs());
            if !plan.allows("whiteboard", now_secs()) {
                return Ok(err(
                    StatusCode::FORBIDDEN,
                    "whiteboards are not part of this organization's plan",
                ));
            }
        }
    }
    match db
        .create_file(body.workspace_id, &path, &doc_id, "text", None, now_secs())
        .await
    {
        Ok(file) => {
            let _ = db
                .audit(
                    user.org_id,
                    Some(user.id),
                    "create_file",
                    Some(&path),
                    now_secs(),
                )
                .await;
            Ok(warp::reply::json(&json!({ "file": file })).into_response())
        }
        Err(_) => Ok(err(
            StatusCode::BAD_REQUEST,
            "could not create file (name may already exist)",
        )),
    }
}

/// MIME inference for ZIP entries (ZIP itself carries no trusted MIME type).
fn mime_from_path(path: &str) -> Option<String> {
    let ext = path.rsplit('.').next()?.to_ascii_lowercase();
    let mime = match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "pdf" => "application/pdf",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "ogg" => "audio/ogg",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        _ => return None,
    };
    Some(mime.to_string())
}

/// Extract a bounded ZIP, rejecting traversal, symlinks, duplicate paths and
/// decompression bombs BEFORE any database changes are attempted.
fn unpack_workspace_zip(body: bytes::Bytes) -> anyhow::Result<Vec<ImportedFile>> {
    use std::io::Read as _;
    const MAX_FILE: u64 = 32 * 1024 * 1024;
    const MAX_TOTAL: u64 = 128 * 1024 * 1024;
    let mut archive = zip::ZipArchive::new(std::io::Cursor::new(body))?;
    if archive.len() > 6000 {
        anyhow::bail!("too many ZIP entries");
    }
    let mut entries = Vec::new();
    let mut dirs = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let mut total = 0u64;
    for i in 0..archive.len() {
        let mut entry = archive.by_index(i)?;
        if entry.unix_mode().is_some_and(|mode| mode & 0o170000 == 0o120000) {
            anyhow::bail!("ZIP contains a symlink");
        }
        // Common ZIP tools prefix paths with "./"; no other dot or parent
        // components are accepted. A literal leading slash is also rejected.
        let name = entry.name().strip_prefix("./").unwrap_or(entry.name());
        let path = clean_path(name.trim_end_matches('/'))
            .ok_or_else(|| anyhow::anyhow!("ZIP contains an unsafe path"))?;
        if !seen.insert(path.clone()) {
            anyhow::bail!("ZIP contains duplicate paths");
        }
        if entry.is_dir() {
            dirs.push(path);
            continue;
        }
        if entry.size() > MAX_FILE || total + entry.size() > MAX_TOTAL {
            anyhow::bail!("ZIP exceeds the size limit");
        }
        let mut bytes = Vec::new();
        (&mut entry).take(MAX_FILE + 1).read_to_end(&mut bytes)?;
        if bytes.len() as u64 > MAX_FILE {
            anyhow::bail!("ZIP entry exceeds 32 MB");
        }
        total += bytes.len() as u64;
        if total > MAX_TOTAL {
            anyhow::bail!("ZIP exceeds 128 MB uncompressed");
        }
        let mime = mime_from_path(&path);
        let is_text = mime.is_none()
            && !path.to_ascii_lowercase().ends_with(".board")
            && bytes.len() <= 1_000_000
            && !bytes.contains(&0)
            && std::str::from_utf8(&bytes).is_ok();
        entries.push(ImportedFile {
            mime,
            path,
            bytes,
            is_text,
        });
    }
    for dir in dirs {
        if !entries.iter().any(|e| e.path.starts_with(&format!("{dir}/"))) {
            let path = format!("{dir}/.keep");
            if path.len() > 512 { anyhow::bail!("ZIP directory path is too long"); }
            entries.push(ImportedFile { path, mime: None, bytes: Vec::new(), is_text: true });
        }
    }
    if entries.len() > 5000 {
        anyhow::bail!("ZIP has more than 5000 files");
    }
    Ok(entries)
}

/// Authorization snapshot for an incoming body. A cookie resolved before
/// the client sends its bytes is not permission to commit them afterward.
struct WorkspaceIngress {
    db: Database,
    token: String,
    user_id: i64,
    actor_org: Option<i64>,
    role: String,
    workspace_id: i64,
    group_id: i64,
    target_org: i64,
}

// The caller holds the access gate. Resolve the live cookie, workspace and
// group membership without caches; a missing resource and a hidden one are
// both forbidden, while a database error can be retried.
async fn ingress_target(
    db: &Database,
    token: &str,
    workspace_id: i64,
) -> Result<(User, Workspace, Group), Rejection> {
    let (user, _) = db.fresh_live_session(token).await
        .map_err(|e| warp::reject::custom(DatabaseBusy(e)))?
        .ok_or_else(|| warp::reject::custom(Unauthorized))?;
    let workspace = db.get_workspace(workspace_id).await
        .map_err(|e| warp::reject::custom(DatabaseBusy(e)))?
        .ok_or_else(|| warp::reject::custom(Forbidden))?;
    let group = membership_group(db, &user, workspace.group_id).await?;
    Ok((user, workspace, group))
}

async fn admit_workspace_ingress(
    workspace_id: i64,
    session: Option<String>,
    db: Database,
) -> Result<WorkspaceIngress, Rejection> {
    let token = session.ok_or_else(|| warp::reject::custom(Unauthorized))?;
    let (user, workspace, group) = {
        let _gate = crate::access_gate().read().await;
        ingress_target(&db, &token, workspace_id).await?
    }; // Do not retain a gate while reading a client-controlled body.
    Ok(WorkspaceIngress {
        db, token, user_id: user.id, actor_org: user.org_id, role: user.role,
        workspace_id: workspace.id, group_id: group.id, target_org: group.org_id,
    })
}

async fn admit_upload(
    q: WsUpload, session: Option<String>, db: Database,
) -> Result<WorkspaceIngress, Rejection> {
    admit_workspace_ingress(q.workspace_id, session, db).await
}

impl WorkspaceIngress {
    // Called under the commit gate and again after a quota wait. Even if the
    // actor still has access to a moved workspace, the old upload was not
    // authorized for its new audience.
    async fn current_actor(&self) -> Result<User, Rejection> {
        let (user, _, group) = ingress_target(&self.db, &self.token, self.workspace_id).await?;
        if user.id != self.user_id || user.org_id != self.actor_org || user.role != self.role
            || group.id != self.group_id || group.org_id != self.target_org
        {
            return Err(warp::reject::custom(Forbidden));
        }
        Ok(user)
    }
}

/// Import a ZIP into the workspace atomically. Existing files are never
/// overwritten; numbered names preserve both sides of a collision.
async fn import_workspace(
    admission: WorkspaceIngress,
    body: bytes::Bytes,
) -> Result<impl Reply, Rejection> {
    // Decompress and validate untrusted bytes without blocking scope changes.
    let files = match unpack_workspace_zip(body) {
        Ok(files) => files,
        Err(e) => return Ok(err(StatusCode::BAD_REQUEST, &format!("invalid ZIP: {e}"))),
    };
    let _gate = crate::access_gate().read().await;
    let user = admission.current_actor().await?;
    let db = &admission.db;
    let ws_id = admission.workspace_id;
    match db.import_files(ws_id, &files, now_secs()).await {
        Ok(added) => {
            let _ = db.audit(user.org_id, Some(user.id), "import_workspace", Some(&format!("{} files", added.len())), now_secs()).await;
            Ok(warp::reply::json(&json!({ "files": added })).into_response())
        }
        Err(e) => {
            warn!("import_workspace {ws_id}: {e}");
            Ok(err(StatusCode::CONFLICT, "ZIP import failed; no files were added"))
        }
    }
}

async fn read_part(part: Part) -> Result<Vec<u8>, warp::Error> {
    part.stream()
        .try_fold(Vec::new(), |mut acc, buf| async move {
            acc.extend_from_slice(buf.chunk());
            Ok(acc)
        })
        .await
}

async fn upload_file(
    admission: WorkspaceIngress,
    mut form: FormData,
) -> Result<impl Reply, Rejection> {
    let mut found: Option<(String, Option<String>, Vec<u8>)> = None;
    loop {
        match form.try_next().await {
            Ok(Some(part)) => {
                if part.name() == "file" {
                    let filename = clean_path(part.filename().unwrap_or("upload"))
                        .unwrap_or_else(|| "upload".to_string());
                    let mime = part.content_type().map(|s| s.to_string());
                    let bytes = match read_part(part).await {
                        Ok(b) => b,
                        Err(_) => return Ok(err(StatusCode::BAD_REQUEST, "could not read file")),
                    };
                    found = Some((filename, mime, bytes));
                    break;
                }
            }
            Ok(None) => break,
            Err(_) => return Ok(err(StatusCode::BAD_REQUEST, "invalid upload")),
        }
    }
    let (filename, mime, bytes) = match found {
        Some(f) => f,
        None => return Ok(err(StatusCode::BAD_REQUEST, "no file field")),
    };
    // Text uploads (source, .txt, .md, JSON…) open in the editor; store them as
    // seeded OT documents so they're readable and collaboratively editable.
    // Anything that isn't valid UTF-8, contains a NUL byte, or is large stays a
    // binary blob. Whiteboard scenes (.board) stay binary even though the JSON
    // is valid UTF-8 — they're overwritten wholesale by the client via the blob
    // route, never edited as text. ponytail: 1 MB text cap keeps huge files out
    // of the in-memory OT model; raise it if real docs get truncated to binary.
    let is_board = filename.to_lowercase().ends_with(".board");
    let text = if !is_board && bytes.len() <= 1_000_000 {
        std::str::from_utf8(&bytes)
            .ok()
            .filter(|s| !s.contains('\0'))
    } else {
        None
    };
    let _gate = crate::access_gate().read().await;
    let user = admission.current_actor().await?;
    let db = &admission.db;
    // Plan limits are checked where content is added, and the bytes that count
    // toward them include document text — a ceiling on uploads alone is escaped
    // by typing. The reservation's guard is bound out here because it has to
    // stay held until the content below is actually written.
    let mut _quota_hold = None;
    if let Some(org) = user.org_id {
        let plan = crate::licence::plan_for(org, now_secs());
        if is_board && !plan.allows("whiteboard", now_secs()) {
            return Ok(err(
                StatusCode::FORBIDDEN,
                "whiteboards are not part of this organization's plan",
            ));
        }
        match db
            .reserve_content_bytes(org, bytes.len() as i64, plan.storage_bytes())
            .await
        {
            Ok(crate::database::Quota::Admitted(hold)) => _quota_hold = Some(hold),
            Ok(crate::database::Quota::Over) => {
                return Ok(err(
                    StatusCode::INSUFFICIENT_STORAGE,
                    "this organization has used the storage in its plan",
                ))
            }
            Ok(crate::database::Quota::Unlimited) => {}
            Err(_) => {
                return Ok(err(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "could not check this organization's storage use",
                ))
            }
        }
    }
    // A quota reservation can itself wait for a prior writer. Recheck the
    // live cookie after that wait, before any persistent file row is created.
    let user = admission.current_actor().await?;
    let doc_id = random_doc_id();
    let file = match db
        .create_uploaded_file(
            admission.workspace_id,
            &filename,
            &doc_id,
            mime.as_deref(),
            text,
            &bytes,
            now_secs(),
        )
        .await
    {
        Ok(file) => file,
        Err(e) => {
            warn!("upload_file {filename}: {e}");
            return Ok(err(StatusCode::CONFLICT, "could not store file (name may already exist)"));
        }
    };
    let _ = db
        .audit(
            user.org_id,
            Some(user.id),
            "upload",
            Some(&filename),
            now_secs(),
        )
        .await;
    Ok(warp::reply::json(&json!({ "file": file })).into_response())
}

/// Whether the user may access a file through its workspace scope.
async fn file_allowed(db: &Database, user: &User, file_id: i64) -> bool {
    let file = match db.get_file(file_id).await.ok().flatten() {
        Some(file) => file,
        None => return false,
    };
    ensure_ws(db, user, file.workspace_id).await.is_ok()
}

async fn delete_file(file_id: i64, user: User, db: Database, live: LiveDocs, boards: LiveBoards) -> Result<impl Reply, Rejection> {
    let _gate = crate::access_gate().write().await;
    let user = current_actor(&db, &user).await?;
    if !file_allowed(&db, &user, file_id).await {
        return Err(warp::reject::custom(Forbidden));
    }
    let path = db.get_file(file_id).await.ok().flatten().map(|f| f.path);
    match db.delete_file(file_id).await {
        Ok(doc_id) => {
            evict_documents(&live, &[doc_id]);
            evict_boards(&boards, &[file_id]);
        }
        Err(e) => {
            warn!("delete_file {file_id}: {e}");
            return Ok(err(StatusCode::INTERNAL_SERVER_ERROR, "could not delete file"));
        }
    }
    let _ = db
        .audit(
            user.org_id,
            Some(user.id),
            "delete_file",
            path.as_deref(),
            now_secs(),
        )
        .await;
    Ok(warp::reply::json(&json!({ "ok": true })).into_response())
}

/// Overwrite a text file's collaborative document wholesale. This backs the
/// single-user editor the client falls back to for oversized files, where the
/// live OT session is disabled; the client only calls it when no other editor
/// is expected to be active on the file.
async fn put_file_text(
    file_id: i64,
    user: User,
    body: serde_json::Value,
    db: Database,
    live: LiveDocs,
) -> Result<impl Reply, Rejection> {
    // The gate keeps a collaborative session from opening between the live
    // check below and the overwrite, which would lose that editor's work.
    let _gate = crate::access_gate().write().await;
    let user = current_actor(&db, &user).await?;
    if !file_allowed(&db, &user, file_id).await {
        return Err(warp::reject::custom(Forbidden));
    }
    let file = match db.get_file(file_id).await.ok().flatten() {
        Some(f) => f,
        None => return Ok(err(StatusCode::NOT_FOUND, "no such file")),
    };
    if file.kind != "text" {
        return Ok(err(StatusCode::BAD_REQUEST, "not a text file"));
    }
    if live.contains_key(&file.doc_id) {
        return Ok(err(StatusCode::CONFLICT, "this file has a live collaborative editor"));
    }
    let text = match body["text"].as_str() {
        Some(t) => t.to_string(),
        None => return Ok(err(StatusCode::BAD_REQUEST, "missing text")),
    };
    match db.store_document_text(&file.doc_id, &text).await {
        Ok(()) => Ok(warp::reply::json(&json!({ "ok": true })).into_response()),
        Err(_) => Ok(err(StatusCode::INTERNAL_SERVER_ERROR, "could not save text")),
    }
}

async fn move_file(
    file_id: i64,
    user: User,
    db: Database,
    body: MoveFile,
) -> Result<impl Reply, Rejection> {
    if !file_allowed(&db, &user, file_id).await {
        return Err(warp::reject::custom(Forbidden));
    }
    let path = match clean_path(&body.path) {
        Some(p) => p,
        None => return Ok(err(StatusCode::BAD_REQUEST, "invalid path")),
    };
    match db.rename_file(file_id, &path).await {
        Ok(_) => Ok(warp::reply::json(&json!({ "ok": true })).into_response()),
        Err(_) => Ok(err(
            StatusCode::BAD_REQUEST,
            "a file already exists at that path",
        )),
    }
}

/// Per-thread summary for the sidebar: latest message (id, sender, preview, time)
/// plus the unread count relative to the client's read markers. Carries message
/// previews, so it's ECIES-sealed like the rest of chat.
/// ponytail: one COUNT query per thread — fine for the small locked-down orgs this
/// targets; batch into a single grouped query if peer counts ever get large.
async fn chat_overview(
    session: Option<String>,
    db: Database,
    epk: Option<String>,
    raw: bytes::Bytes,
) -> Result<impl Reply, Rejection> {
    // The HTTP body may arrive long after an earlier authentication lookup.
    // Resolve the actual cookie while scope-changing writes are excluded, and
    // keep that barrier across group/peer selection and preview reads.
    let _gate = crate::access_gate().read().await;
    let user = polls::actor(&db, session.clone()).await?;
    let req: OverviewReq = crypto::open_request(&epk, &raw)
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default();

    let gs = if let Some(id) = req.group_id {
        match polls::group_for_actor(&db, &user, id).await {
            Ok(_) => match db.group_last_msg(id).await
                .map_err(|e| warp::reject::custom(DatabaseBusy(e)))? {
                Some((last_id, sender, body, at)) => {
                    let unread = db
                        .group_unread_count(
                            id,
                            user.id,
                            req.group_read
                                .as_ref()
                                .and_then(|m| m.get(&id))
                                .copied()
                                .unwrap_or(0),
                        )
                        .await
                        .map_err(|e| warp::reject::custom(DatabaseBusy(e)))?;
                    Some(
                        json!({ "last_id": last_id, "last_sender": sender, "body": preview(&body), "at": at, "unread": unread }),
                    )
                }
                None => None,
            },
            // Preserve the indistinguishable null result for a hidden or
            // unknown selected group; storage errors aren't empty threads.
            Err(rejection) if rejection.find::<Forbidden>().is_some() => None,
            Err(rejection) => return Err(rejection),
        }
    } else {
        None
    };

    let org = if user.role == "root" {
        req.org
    } else {
        user.org_id
    };

    // Per-group summaries for EVERY group the user may see, so the chat
    // sidebar can list personal / group / org conversations with their own
    // preview and unread count.
    let mut gss = Vec::new();
    if let Some(org) = org {
        let groups = if user.role == "root" || user.role == "admin" {
            db.list_groups(org).await
        } else {
            db.list_groups_for_user(org, user.id)
                .await
        }.map_err(|e| warp::reject::custom(DatabaseBusy(e)))?;
        for g in groups {
            let after = req
                .group_read
                .as_ref()
                .and_then(|m| m.get(&g.id))
                .copied()
                .unwrap_or(0);
            let unread = db
                .group_unread_count(g.id, user.id, after)
                .await
                .map_err(|e| warp::reject::custom(DatabaseBusy(e)))?;
            match db.group_last_msg(g.id).await
                .map_err(|e| warp::reject::custom(DatabaseBusy(e)))? {
                Some((last_id, sender, body, at)) => {
                    gss.push(json!({ "group_id": g.id, "name": g.name, "scope": g.scope, "last_id": last_id, "last_sender": sender, "body": preview(&body), "at": at, "unread": unread }));
                }
                None => {
                    gss.push(json!({ "group_id": g.id, "name": g.name, "scope": g.scope, "last_id": 0, "last_sender": serde_json::Value::Null, "body": serde_json::Value::Null, "at": serde_json::Value::Null, "unread": 0 }));
                }
            }
        }
    }

    let mut dms = Vec::new();
    if let Some(org) = org {
        for (peer, last_id, sender, body, at) in
            db.dm_overview(org, user.id).await
                .map_err(|e| warp::reject::custom(DatabaseBusy(e)))?
        {
            let after = req.dm_read.get(&peer).copied().unwrap_or(0);
            let unread = db
                .dm_unread_count(org, user.id, peer, after)
                .await
                .map_err(|e| warp::reject::custom(DatabaseBusy(e)))?;
            dms.push(json!({ "peer_id": peer, "last_id": last_id, "last_sender": sender, "body": preview(&body), "at": at, "unread": unread }));
        }
    }
    // Logout does not use the workspace access gate. A second fresh session
    // lookup prevents a revoked/expired cookie from surviving a long scan.
    let latest = polls::actor(&db, session).await?;
    if latest.id != user.id || latest.role != user.role || latest.org_id != user.org_id {
        return Err(warp::reject::custom(Unauthorized));
    }
    Ok(polls::no_store(crypto::seal_reply(
        &epk,
        &json!({ "gs": gs, "gss": gss, "dms": dms }),
    )))
}

async fn get_chat(
    session: Option<String>,
    db: Database,
    q: ChatQuery,
    epk: Option<String>,
    bounded: Option<String>,
) -> Result<impl Reply, Rejection> {
    let _gate = crate::access_gate().read().await;
    // Poll results include this viewer's selected option. Revalidate the
    // actual session after taking the access gate, not just a cached user ID.
    let user = polls::actor(&db, session).await?;
    let group = polls::group_for_actor(&db, &user, q.group_id).await?;
    let (messages, mut polls) = db.list_messages_with_polls(q.group_id, user.id, 300)
        .await.map_err(|e| warp::reject::custom(DatabaseBusy(e)))?;
    let mut messages = if bounded.as_deref()==Some("1") {
        reaction_pages::live(&db, crate::database::ReactionScope::Group { group:group.id, org:group.org_id }, user.id, messages).await?
    } else {
        let reactions = db.reactions_for_group(group.id, group.org_id, user.id, &messages)
            .await.map_err(|e| warp::reject::custom(DatabaseBusy(e)))?;
        attach_reactions(messages, reactions)
    };
    for message in &mut messages {
        if let Some(id) = message["id"].as_i64() {
            if let Some(poll) = polls.remove(&id) {
                message["poll"] = json!(poll);
            }
        }
    }
    let typing = who_typing(&format!("g:{}", q.group_id), user.id, now_secs());
    Ok(polls::no_store(crypto::seal_reply(
        &epk,
        &json!({ "messages": messages, "typing": typing, "reaction_limit": MAX_DISTINCT_REACTIONS }),
    )))
}

async fn post_chat<S, B>(
    user: User,
    session: Option<String>,
    db: Database,
    q: ChatQuery,
    epk: Option<String>,
    declared_length: Option<u64>,
    body: S,
) -> Result<impl Reply, Rejection>
where
    S: futures::Stream<Item = Result<B, warp::Error>> + Send,
    B: Buf + Send,
{
    let raw = match chat_wire::collect(declared_length, body).await {
        Ok(raw) => raw,
        Err(response) => return Ok(response),
    };
    let _gate = crate::access_gate().read().await;
    let user = streamed_chat_actor(&db, &user, session).await?;
    membership_group(&db, &user, q.group_id).await?;
    let body: ChatPost =
        match crypto::open_request(&epk, &raw).and_then(|b| serde_json::from_slice(&b).ok()) {
            Some(v) => v,
            None => return Ok(err(StatusCode::BAD_REQUEST, "bad payload")),
        };
    let text = body.body.trim();
    if text.is_empty() {
        return Ok(err(StatusCode::BAD_REQUEST, "empty message"));
    }
    if text.len() > 8000 {
        return Ok(err(StatusCode::BAD_REQUEST, "message too long"));
    }
    if db
        .create_message(q.group_id, user.id, text, now_secs())
        .await
        .is_err()
    {
        return Ok(err(
            StatusCode::INTERNAL_SERVER_ERROR,
            "could not send message",
        ));
    }
    Ok(crypto::seal_reply(&epk, &json!({ "ok": true })))
}

/// Clear a group's chat. Admin, root, or the group owner.
async fn clear_chat(user: User, db: Database, q: ChatQuery) -> Result<impl Reply, Rejection> {
    let _gate = crate::access_gate().read().await;
    let user = current_actor(&db, &user).await?;
    let g = ensure_group(&db, &user, q.group_id).await?;
    if user.role != "admin" && user.role != "root" && !group_owner(&db, &user, g.id).await {
        return Err(warp::reject::custom(Forbidden));
    }
    match db.clear_messages(g.id).await {
        Ok(()) => Ok(warp::reply::json(&json!({ "ok": true })).into_response()),
        Err(e) => {
            warn!("clear_messages {}: {e}", g.id);
            Ok(err(StatusCode::INTERNAL_SERVER_ERROR, "could not clear chat"))
        }
    }
}

/// Resolve the org for a DM and verify the peer is a co-member. Returns the org.
async fn dm_ctx(db: &Database, user: &User, q: &DmQuery) -> Result<i64, Rejection> {
    let org = dm_org(user, q).ok_or_else(|| warp::reject::custom(Forbidden))?;
    // The peer must belong to the same org; the actor must too (or be root).
    let peer_ok = db.user_org(q.with).await.ok().flatten() == Some(org);
    let self_ok = user.role == "root" || user.org_id == Some(org);
    if peer_ok && self_ok {
        Ok(org)
    } else {
        Err(warp::reject::custom(Forbidden))
    }
}

async fn get_dm(
    session: Option<String>,
    db: Database,
    q: DmQuery,
    epk: Option<String>,
    bounded: Option<String>,
) -> Result<impl Reply, Rejection> {
    let _gate = crate::access_gate().read().await;
    let user = membership_actor(&db, session).await?;
    let org = dm_ctx(&db, &user, &q).await?;
    let messages = db
        .list_dm(org, user.id, q.with, 300)
        .await
        .map_err(|e| warp::reject::custom(DatabaseBusy(e)))?;
    let messages = if bounded.as_deref()==Some("1") {
        reaction_pages::live(&db, crate::database::ReactionScope::Dm { org, actor:user.id, peer:q.with }, user.id, messages).await?
    } else {
        let reactions = db.reactions_for_dm(org, user.id, q.with, user.id, &messages)
            .await.map_err(|e| warp::reject::custom(DatabaseBusy(e)))?;
        attach_reactions(messages, reactions)
    };
    let typing = who_typing(&dm_scope(user.id, q.with), user.id, now_secs());
    Ok(polls::no_store(crypto::seal_reply(
        &epk,
        &json!({ "messages": messages, "typing": typing, "reaction_limit": MAX_DISTINCT_REACTIONS }),
    )))
}

async fn post_dm<S, B>(
    user: User,
    session: Option<String>,
    db: Database,
    q: DmQuery,
    epk: Option<String>,
    declared_length: Option<u64>,
    body: S,
) -> Result<impl Reply, Rejection>
where
    S: futures::Stream<Item = Result<B, warp::Error>> + Send,
    B: Buf + Send,
{
    let raw = match chat_wire::collect(declared_length, body).await {
        Ok(raw) => raw,
        Err(response) => return Ok(response),
    };
    let _gate = crate::access_gate().read().await;
    let user = streamed_chat_actor(&db, &user, session).await?;
    let org = dm_ctx(&db, &user, &q).await?;
    let body: ChatPost =
        match crypto::open_request(&epk, &raw).and_then(|b| serde_json::from_slice(&b).ok()) {
            Some(v) => v,
            None => return Ok(err(StatusCode::BAD_REQUEST, "bad payload")),
        };
    let text = body.body.trim();
    if text.is_empty() {
        return Ok(err(StatusCode::BAD_REQUEST, "empty message"));
    }
    if text.len() > 8000 {
        return Ok(err(StatusCode::BAD_REQUEST, "message too long"));
    }
    if db
        .create_dm(org, user.id, q.with, text, now_secs())
        .await
        .is_err()
    {
        return Ok(err(
            StatusCode::INTERNAL_SERVER_ERROR,
            "could not send message",
        ));
    }
    Ok(crypto::seal_reply(&epk, &json!({ "ok": true })))
}

/// Clear a 1:1 conversation. Either participant may do this (clears for both).
async fn clear_dm(user: User, db: Database, q: DmQuery) -> Result<impl Reply, Rejection> {
    let _gate = crate::access_gate().read().await;
    let user = current_actor(&db, &user).await?;
    let org = dm_ctx(&db, &user, &q).await?;
    match db.clear_dm(org, user.id, q.with).await {
        Ok(()) => Ok(warp::reply::json(&json!({ "ok": true })).into_response()),
        Err(e) => {
            warn!("clear_dm {org}: {e}");
            Ok(err(StatusCode::INTERNAL_SERVER_ERROR, "could not clear conversation"))
        }
    }
}

/// Validate an edited body (shared by chat + DM edits).
fn valid_edit(text: &str) -> Option<&str> {
    let t = text.trim();
    if t.is_empty() || t.len() > 8000 {
        None
    } else {
        Some(t)
    }
}

/// Edit one of your own group-chat messages. Author-scoped in the query, so
/// there's no separate ownership check to get wrong.
async fn edit_chat<S, B>(
    id: i64,
    user: User,
    session: Option<String>,
    db: Database,
    epk: Option<String>,
    declared_length: Option<u64>,
    body: S,
) -> Result<impl Reply, Rejection>
where
    S: futures::Stream<Item = Result<B, warp::Error>> + Send,
    B: Buf + Send,
{
    let raw = match chat_wire::collect(declared_length, body).await {
        Ok(raw) => raw,
        Err(response) => return Ok(response),
    };
    let body: EditBody =
        match crypto::open_request(&epk, &raw).and_then(|b| serde_json::from_slice(&b).ok()) {
            Some(v) => v,
            None => return Ok(err(StatusCode::BAD_REQUEST, "bad payload")),
        };
    let text = match valid_edit(&body.body) {
        Some(t) => t,
        None => return Ok(err(StatusCode::BAD_REQUEST, "empty or oversized message")),
    };
    let _gate = crate::access_gate().read().await;
    let user = streamed_chat_actor(&db, &user, session).await?;
    let group_id = db.message_group(id).await.ok().flatten()
        .ok_or_else(|| warp::reject::custom(Forbidden))?;
    membership_group(&db, &user, group_id).await?;
    match db.edit_message(id, user.id, text, now_secs()).await {
        Ok(true) => Ok(crypto::seal_reply(&epk, &json!({ "ok": true }))),
        _ => Ok(err(StatusCode::FORBIDDEN, "cannot edit this message")),
    }
}

/// Authors can delete their own messages. Group managers can moderate any
/// message in their group; they still cannot read/moderate private DMs.
async fn delete_chat_msg(id: i64, user: User, db: Database) -> Result<impl Reply, Rejection> {
    let _gate = crate::access_gate().read().await;
    let user = current_actor(&db, &user).await?;
    let group_id = match db.message_group(id).await {
        Ok(Some(id)) => id,
        Ok(None) => return Ok(err(StatusCode::NOT_FOUND, "message not found")),
        Err(_) => return Ok(err(StatusCode::INTERNAL_SERVER_ERROR, "could not delete message")),
    };
    ensure_group(&db, &user, group_id).await?;
    let moderator = group_owner(&db, &user, group_id).await;
    match db.delete_message(id, user.id, moderator).await {
        Ok(true) => Ok(warp::reply::json(&json!({ "ok": true })).into_response()),
        Ok(false) => Ok(err(StatusCode::FORBIDDEN, "cannot delete this message")),
        Err(e) => {
            warn!("delete_chat_msg {id}: {e}");
            Ok(err(StatusCode::INTERNAL_SERVER_ERROR, "could not delete message"))
        }
    }
}

/// The author/recipient may act on a DM only while they still have access to
/// its org. The UPDATE/DELETE additionally requires the author in SQL.
async fn dm_message_allowed(db: &Database, user: &User, id: i64) -> Result<(), Rejection> {
    let (sender, org, recipient) = db.reaction_context("dm", id).await.ok().flatten()
        .ok_or_else(|| warp::reject::custom(Forbidden))?;
    if (user.id == sender || user.id == recipient)
        && (user.role == "root" || user.org_id == Some(org)) {
        Ok(())
    } else {
        Err(warp::reject::custom(Forbidden))
    }
}

/// Edit one of your own direct messages (sender-scoped).
async fn edit_dm<S, B>(
    id: i64,
    user: User,
    session: Option<String>,
    db: Database,
    epk: Option<String>,
    declared_length: Option<u64>,
    body: S,
) -> Result<impl Reply, Rejection>
where
    S: futures::Stream<Item = Result<B, warp::Error>> + Send,
    B: Buf + Send,
{
    let raw = match chat_wire::collect(declared_length, body).await {
        Ok(raw) => raw,
        Err(response) => return Ok(response),
    };
    let body: EditBody =
        match crypto::open_request(&epk, &raw).and_then(|b| serde_json::from_slice(&b).ok()) {
            Some(v) => v,
            None => return Ok(err(StatusCode::BAD_REQUEST, "bad payload")),
        };
    let text = match valid_edit(&body.body) {
        Some(t) => t,
        None => return Ok(err(StatusCode::BAD_REQUEST, "empty or oversized message")),
    };
    let _gate = crate::access_gate().read().await;
    let user = streamed_chat_actor(&db, &user, session).await?;
    dm_message_allowed(&db, &user, id).await?;
    match db.edit_dm(id, user.id, text, now_secs()).await {
        Ok(true) => Ok(crypto::seal_reply(&epk, &json!({ "ok": true }))),
        _ => Ok(err(StatusCode::FORBIDDEN, "cannot edit this message")),
    }
}

/// Delete one of your own direct messages.
async fn delete_dm_msg(id: i64, user: User, db: Database) -> Result<impl Reply, Rejection> {
    let _gate = crate::access_gate().read().await;
    let user = current_actor(&db, &user).await?;
    dm_message_allowed(&db, &user, id).await?;
    match db.delete_dm_message(id, user.id).await {
        Ok(true) => Ok(warp::reply::json(&json!({ "ok": true })).into_response()),
        _ => Ok(err(StatusCode::FORBIDDEN, "cannot delete this message")),
    }
}

/// "I'm typing" ping for a group chat (ephemeral, no body).
async fn typing_chat(user: User, db: Database, q: ChatQuery) -> Result<impl Reply, Rejection> {
    ensure_group(&db, &user, q.group_id).await?;
    mark_typing(format!("g:{}", q.group_id), user.id, now_secs());
    Ok(warp::reply::json(&json!({ "ok": true })).into_response())
}

/// "I'm typing" ping for a 1:1 conversation.
async fn typing_dm(user: User, db: Database, q: DmQuery) -> Result<impl Reply, Rejection> {
    let _ = dm_ctx(&db, &user, &q).await?;
    mark_typing(dm_scope(user.id, q.with), user.id, now_secs());
    Ok(warp::reply::json(&json!({ "ok": true })).into_response())
}

/// Heartbeat: record that the caller is currently online.
async fn presence_ping(user: User, db: Database) -> Result<impl Reply, Rejection> {
    let _ = db.touch_last_seen(user.id, now_secs()).await;
    Ok(warp::reply::json(&json!({ "ok": true })).into_response())
}

/// Who in the org is online / when they were last seen.
async fn presence_get(user: User, db: Database, q: OrgQuery) -> Result<impl Reply, Rejection> {
    let now = now_secs();
    let list = match acting_org(&user, &q) {
        Some(org) => db.org_presence(org).await.unwrap_or_default(),
        None => Vec::new(),
    };
    let presence: Vec<_> = list
        .into_iter()
        .map(|(id, seen)| json!({ "id": id, "last_seen": seen, "online": now - seen < 45 }))
        .collect();
    Ok(warp::reply::json(&json!({ "presence": presence })).into_response())
}

/// Recent audit entries. Admins see their org; root sees every org.
async fn audit_log(user: User, db: Database) -> Result<impl Reply, Rejection> {
    if user.role != "admin" && user.role != "root" {
        return Err(warp::reject::custom(Forbidden));
    }
    let all = user.role == "root";
    let entries = db
        .list_audit(user.org_id, all, 300)
        .await
        .unwrap_or_default();
    Ok(warp::reply::json(&json!({ "entries": entries })).into_response())
}

/// Owner-only instance-wide storage readout (never expose other orgs' usage).
/// Every organization's plan beside what it has actually used, so an owner sees
/// the headroom before a request is refused rather than after. A limit of `null`
/// means unlimited — either no licence key is configured, or the plan simply has
/// no cap — which is deliberately not the same as zero.
async fn plan_usage(db: &Database) -> Vec<serde_json::Value> {
    let now = now_secs();
    let orgs = db.list_orgs().await.unwrap_or_default();
    let mut out = Vec::with_capacity(orgs.len());
    for org in orgs {
        let plan = crate::licence::plan_for(org.id, now);
        let unlimited = |value: i64| -> Option<i64> {
            (value != i64::MAX).then_some(value)
        };
        out.push(json!({
            "org": org.id,
            "org_name": org.name,
            "plan": plan.name(),
            "licensed": !plan.unlicensed,
            "seats": unlimited(plan.seats()),
            "seats_used": db.org_user_count(org.id).await.unwrap_or(0),
            "storage_bytes": unlimited(plan.storage_bytes()),
            "storage_used": db.org_content_bytes(org.id).await.unwrap_or(0),
            "features": plan.claims.features.clone(),
            "exp": plan.claims.exp,
        }));
    }
    out
}

async fn admin_storage(user: User, db: Database, databases: Option<Databases>) -> Result<impl Reply, Rejection> {
    if user.role != "root" {
        return Err(warp::reject::custom(Forbidden));
    }
    const TABLES: &[&str] = &[
        "users",
        "org",
        "groups",
        "group_member",
        "workspace",
        "file",
        "document",
        "message",
        "dm",
        "reaction",
        "chat_image",
        "file_blob",
        "audit",
        "session",
        "org_keys",
    ];
    let mut tables = Vec::new();
    for table in TABLES {
        if let Ok(rows) = db.table_rows(table).await {
            tables.push(json!({ "name": table, "rows": rows }));
        }
    }
    // Where each organization's content lives, and how current its schema is.
    // An instance predating per-org databases has no registry, and a registry
    // that cannot survey its files is a survey gap, not a broken storage page:
    // either way the field is simply absent rather than a lie or an error.
    let report = match &databases {
        Some(registry) => registry.report().await.ok(),
        None => None,
    };
    let keys = db.org_key_count().await.ok();
    let mut body = json!({
        "db_bytes": db.db_size_bytes().await.unwrap_or(0),
        "free_bytes": db.free_bytes().await.unwrap_or(0),
        "blob_bytes": db.blob_bytes().await.unwrap_or(0),
        "object_bytes": db.object_bytes().await.unwrap_or(0),
        "blob_backend": db.blob_backend(),
        // Whether content is encrypted per organization is the fact a deletion's
        // irreversibility rests on, so the console says it rather than leaving it
        // in the server log. `null` keys means the count could not be read — which
        // is not the same claim as "no keys exist".
        "sealing": json!({
            "active": db.content_sealed(),
            "keys": keys,
            "key_source": crate::keystore::source(),
        }),
        // Plans are per org and verified offline; the console shows what this
        // deployment is enforcing so an owner is never guessing at a refusal.
        "licence": json!({
            "enforcing": crate::licence::enforcing(),
            "plans": plan_usage(&db).await,
        }),
        "tables": tables,
    });
    if let Some(report) = report {
        if let Ok(value) = serde_json::to_value(report) {
            body["databases"] = value;
        }
    }
    Ok(warp::reply::json(&body).into_response())
}

/// Owner-only forced compaction. No external process should open the live DB.
async fn admin_compact(user: User, db: Database) -> Result<impl Reply, Rejection> {
    if user.role != "root" {
        return Err(warp::reject::custom(Forbidden));
    }
    let retention = std::env::var("CORTEX_AUDIT_RETENTION_DAYS")
        .ok()
        .and_then(|s| s.parse::<i64>().ok())
        .filter(|&n| (1..=3650).contains(&n))
        .unwrap_or(180);
    match db.maintain(now_secs(), retention, true).await {
        Ok(report) => {
            let _ = db.audit(None, Some(user.id), "compact", None, now_secs()).await;
            Ok(warp::reply::json(&report).into_response())
        }
        Err(e) => {
            warn!("owner compact: {e}");
            Ok(err(StatusCode::SERVICE_UNAVAILABLE, "compaction failed; see server log"))
        }
    }
}

#[derive(serde::Deserialize)]
struct AuditToggle {
    enabled: bool,
}

/// Root-only: is the audit log recording, and how many rows is it holding?
async fn admin_audit_get(user: User, db: Database) -> Result<impl Reply, Rejection> {
    if user.role != "root" {
        return Err(warp::reject::custom(Forbidden));
    }
    let enabled = db.audit_enabled().await;
    let rows = db.table_rows("audit").await.unwrap_or(0);
    Ok(warp::reply::json(&json!({ "enabled": enabled, "rows": rows })).into_response())
}

async fn admin_audit_set(
    user: User,
    db: Database,
    body: AuditToggle,
) -> Result<impl Reply, Rejection> {
    if user.role != "root" {
        return Err(warp::reject::custom(Forbidden));
    }
    // Recorded before the switch flips: once recording is off there is nothing
    // left to write the fact that it was turned off with.
    let _ = db
        .audit(
            None,
            Some(user.id),
            if body.enabled { "audit_on" } else { "audit_off" },
            None,
            now_secs(),
        )
        .await;
    if let Err(e) = db
        .set_setting("audit_enabled", if body.enabled { "1" } else { "0" })
        .await
    {
        warn!("audit toggle: {e}");
        return Ok(err(
            StatusCode::SERVICE_UNAVAILABLE,
            "could not update the audit setting",
        ));
    }
    let rows = db.table_rows("audit").await.unwrap_or(0);
    Ok(warp::reply::json(&json!({ "enabled": body.enabled, "rows": rows })).into_response())
}

async fn admin_audit_clear(user: User, db: Database) -> Result<impl Reply, Rejection> {
    if user.role != "root" {
        return Err(warp::reject::custom(Forbidden));
    }
    match db.clear_audit(None, true).await {
        Ok(removed) => {
            let _ = db
                .audit(None, Some(user.id), "audit_cleared", None, now_secs())
                .await;
            Ok(warp::reply::json(&json!({ "removed": removed })).into_response())
        }
        Err(e) => {
            warn!("audit clear: {e}");
            Ok(err(StatusCode::SERVICE_UNAVAILABLE, "could not clear the audit log"))
        }
    }
}

/// An archive manifest as one zip holding a single `manifest.json`.
fn zip_manifest(manifest: &serde_json::Value) -> Option<Vec<u8>> {
    let body = serde_json::to_vec(manifest).ok()?;
    let mut buf: Vec<u8> = Vec::new();
    {
        use std::io::Write as _;
        let mut zip = zip::ZipWriter::new(std::io::Cursor::new(&mut buf));
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated);
        if zip.start_file("manifest.json", options).is_err()
            || zip.write_all(&body).is_err()
            || zip.finish().is_err()
        {
            return None;
        }
    }
    Some(buf)
}

/// Whole-instance export (root only): every migrated table plus blobs,
/// packaged as a single zip with a manifest.json.
async fn admin_export_all(user: User, db: Database) -> Result<impl Reply, Rejection> {
    if user.role != "root" {
        return Err(warp::reject::custom(Forbidden));
    }
    let tables_obj = match db.export_snapshot().await {
        Ok(tables) => tables,
        Err(e) => {
            warn!("admin_export_all snapshot: {e}");
            return Ok(err(StatusCode::INTERNAL_SERVER_ERROR, "export failed"));
        }
    };
    let manifest = json!({
        "cortex_export": group_purpose::archive_version(&tables_obj),
        "scope": "instance",
        "exported_at": now_secs(),
        "tables": serde_json::Value::Object(tables_obj),
    });
    let buf = match zip_manifest(&manifest) {
        Some(buf) => buf,
        None => return Ok(err(StatusCode::INTERNAL_SERVER_ERROR, "export failed")),
    };
    let _ = db
        .audit(
            user.org_id,
            Some(user.id),
            "export_all",
            Some("full instance export"),
            now_secs(),
        )
        .await;
    let resp = warp::http::Response::builder()
        .header("content-disposition", "attachment; filename=\"nodarc-export.zip\"")
        .header("content-type", "application/zip")
        .body(Body::from(buf))
        .expect("valid response");
    Ok(resp.into_response())
}

/// Single-organization export (root only): one tenant's rows and content, in the
/// same archive shape as a whole-instance export, scoped by `?org=`.
///
/// The filename carries no tenant data: an organization's name is user input, and
/// a header value is not where an unescaped string belongs.
async fn admin_export_org(
    user: User,
    db: Database,
    q: OrgQuery,
) -> Result<impl Reply, Rejection> {
    if user.role != "root" {
        return Err(warp::reject::custom(Forbidden));
    }
    let Some(org_id) = q.org else {
        return Ok(err(
            StatusCode::BAD_REQUEST,
            "exporting one organization has to name it (?org=)",
        ));
    };
    // Checked as a lookup, not by reading the export's error: "no such organization"
    // is a 404 for the console, while anything the export itself refuses is a
    // server-side failure the operator has to see as one.
    match db.get_org(org_id).await {
        Ok(Some(_)) => {}
        Ok(None) => return Ok(err(StatusCode::NOT_FOUND, "no such organization")),
        Err(e) => {
            warn!("admin_export_org lookup {org_id}: {e}");
            return Ok(err(StatusCode::SERVICE_UNAVAILABLE, "could not read organizations"));
        }
    }
    let tables_obj = match db.export_org_snapshot(org_id).await {
        Ok(tables) => tables,
        Err(e) => {
            // A missing data key lands here: the content exists but this install
            // cannot read it, so the archive is refused rather than half-written.
            warn!("admin_export_org snapshot {org_id}: {e}");
            return Ok(err(
                StatusCode::INTERNAL_SERVER_ERROR,
                "export failed; this organization's content could not be read in full",
            ));
        }
    };
    let manifest = json!({
        "cortex_export": group_purpose::archive_version(&tables_obj),
        "scope": "org",
        "org_id": org_id,
        "exported_at": now_secs(),
        "tables": serde_json::Value::Object(tables_obj),
    });
    let buf = match zip_manifest(&manifest) {
        Some(buf) => buf,
        None => return Ok(err(StatusCode::INTERNAL_SERVER_ERROR, "export failed")),
    };
    let _ = db
        .audit(
            Some(org_id),
            Some(user.id),
            "export_org",
            Some(&format!("organization {org_id} export")),
            now_secs(),
        )
        .await;
    let resp = warp::http::Response::builder()
        .header(
            "content-disposition",
            "attachment; filename=\"nodarc-org-export.zip\"",
        )
        .header("content-type", "application/zip")
        .body(Body::from(buf))
        .expect("valid response");
    Ok(resp.into_response())
}

/// Whole-instance import (root only): replace everything in this instance with
/// the contents of a previous export. Destructive — the current dataset is
/// wiped first (inside one transaction) and all users are signed out.
async fn admin_import_all(
    user: User,
    session: Option<String>,
    body: bytes::Bytes,
    db: Database,
    live: LiveDocs,
    boards: LiveBoards,
) -> Result<impl Reply, Rejection> {
    if user.role != "root" {
        return Err(warp::reject::custom(Forbidden));
    }
    let mut archive = match zip::ZipArchive::new(std::io::Cursor::new(body)) {
        Ok(a) => a,
        Err(_) => {
            return Ok(err(StatusCode::BAD_REQUEST, "not a valid export archive"));
        }
    };
    let mut manifest: serde_json::Value = match archive
        .by_name("manifest.json")
        .ok()
        .map(|f| serde_json::from_reader(std::io::Read::take(f, 512 * 1024 * 1024)))
    {
        Some(Ok(m)) => m,
        _ => {
            return Ok(err(StatusCode::BAD_REQUEST, "missing manifest.json"));
        }
    };
    if !group_purpose::valid_archive_tables(&mut manifest) {
        return Ok(err(StatusCode::BAD_REQUEST, "unrecognized or incomplete export format"));
    }
    // Serialize authorization, the scoped archive guard and destructive work.
    // Parsing the ZIP does not hold this gate, and may have taken long enough
    // for a previous restore or owner credential change to revoke this session.
    let _gate = crate::access_gate().write().await;
    let session = session.ok_or_else(|| warp::reject::custom(Unauthorized))?;
    let user = db.fresh_session_user(&session, now_secs()).await
        .map_err(|e| warp::reject::custom(DatabaseBusy(e)))?
        .ok_or_else(|| warp::reject::custom(Unauthorized))?;
    if user.role != "root" {
        return Err(warp::reject::custom(Forbidden));
    }
    // A single-organization archive replaces everything in this instance the same
    // way a whole-instance one does, and it cannot be merged: row ids travel as they
    // were, so renumbering them to fit alongside an existing tenant is what would
    // let one organization inherit another's rows. So it is only accepted where the
    // archive can be the whole truth — an instance with no other organization.
    if manifest["scope"] == json!("org") {
        let Some(org_id) = manifest["org_id"].as_i64() else {
            return Ok(err(
                StatusCode::BAD_REQUEST,
                "organization archive names no organization",
            ));
        };
        let others = match db.orgs_other_than(org_id).await {
            Ok(others) => others,
            Err(e) => {
                warn!("admin_import_all org guard: {e}");
                return Ok(err(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "could not check this instance's organizations",
                ));
            }
        };
        if !others.is_empty() {
            let names: Vec<String> = others
                .iter()
                .map(|(id, name)| format!("{name} (#{id})"))
                .collect();
            warn!("admin_import_all refused an organization archive beside {}", names.len());
            return Ok(err(
                StatusCode::CONFLICT,
                &format!(
                    "this archive holds one organization and a restore replaces everything; \
                     this instance also holds {} — export the whole instance instead ({})",
                    names.len(),
                    names.join(", ")
                ),
            ));
        }
    }
    let tables = manifest["tables"].as_object();
    let mut restore: Vec<(String, Vec<serde_json::Value>)> = Vec::new();
    for table in Database::MIGRATE_TABLES {
        let rows = tables
            .and_then(|t| t.get(*table))
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        restore.push(((*table).to_string(), rows));
    }
    // Stop editors and persisters BEFORE replacing row ids. Otherwise a
    // pending save from the old dataset can overwrite a newly imported doc
    // with the same id after the import transaction commits.
    let live_ids: Vec<String> = live.iter().map(|item| item.key().clone()).collect();
    if let Err(e) = flush_and_evict(&live, &db, &live_ids).await {
        warn!("admin_import_all flush: {e}");
        return Ok(err(StatusCode::SERVICE_UNAVAILABLE, "could not save live edits"));
    }
    evict_all_boards(&boards);
    if let Err(e) = db.import_replace_all(&restore).await {
        warn!("admin_import_all: {e}");
        return Ok(err(StatusCode::BAD_REQUEST, "import failed; nothing changed"));
    }
    let _ = db
        .audit(
            None,
            // The old actor's numeric ID may name somebody else after a
            // replacement. Record this as a system audit of the restore.
            None,
            "import_all",
            Some("full instance import by previous owner"),
            now_secs(),
        )
        .await;
    Ok(warp::reply::json(&json!({ "ok": true })).into_response())
}

#[cfg(test)]
mod archive_tests {
    use super::*;
    use std::io::Write;

    #[tokio::test]
    async fn workspace_zip_roundtrip_preserves_text_binary_and_empty_folders() {
        let tmp = tempfile::NamedTempFile::new().unwrap();
        let db = Database::new(&format!("sqlite://{}", tmp.path().display())).await.unwrap();
        db.create_user_if_absent("owner", "Owner", "hash", "root", None).await.unwrap();
        let owner = db.get_user_by_email("owner").await.unwrap().unwrap();
        let org = db.create_org("Org", "org", 1).await.unwrap();
        let group = db.create_group(org.id, "Group", owner.id, 1, "group").await.unwrap();
        let ws = db.create_workspace(group.id, "Source", owner.id, 1).await.unwrap();
        let other = db.create_workspace(group.id, "Destination", owner.id, 1).await.unwrap();
        db.create_uploaded_file(ws.id, "docs/hello.txt", "doc-a", None, Some("Unicode ✓"), "Unicode ✓".as_bytes(), 1).await.unwrap();
        db.create_uploaded_file(ws.id, "images/a.png", "doc-b", Some("image/png"), None, &[0, 2, 255], 1).await.unwrap();
        db.create_file(ws.id, "empty/.keep", "doc-c", "text", None, 1).await.unwrap();
        let live: LiveDocs = Default::default();
        let bytes = file_reads::make_archive_for_test(&db.list_files(ws.id).await.unwrap(), &db, &live).await.unwrap();
        let files = unpack_workspace_zip(bytes::Bytes::from(bytes)).unwrap();
        assert_eq!(files.len(), 3);
        assert_eq!(files.iter().find(|f| f.path == "docs/hello.txt").unwrap().bytes, "Unicode ✓".as_bytes());
        assert_eq!(files.iter().find(|f| f.path == "images/a.png").unwrap().bytes, vec![0, 2, 255]);
        assert!(files.iter().any(|f| f.path == "empty/.keep"));
        let imported = db.import_files(other.id, &files, 1).await.unwrap();
        assert_eq!(imported.len(), 3);
        assert_eq!(db.load(&imported.iter().find(|f| f.path == "docs/hello.txt").unwrap().doc_id).await.unwrap().text, "Unicode ✓");
        assert_eq!(db.load_blob(imported.iter().find(|f| f.path == "images/a.png").unwrap().id).await.unwrap().unwrap(), vec![0, 2, 255]);
    }

    #[test]
    fn zip_import_rejects_traversal_and_duplicate_names() {
        fn pack(entries: &[(&str, &[u8])]) -> bytes::Bytes {
            let mut buf = Vec::new();
            {
                let mut zip = zip::ZipWriter::new(std::io::Cursor::new(&mut buf));
                let options = zip::write::SimpleFileOptions::default();
                for (name, data) in entries {
                    zip.start_file(*name, options).unwrap();
                    zip.write_all(data).unwrap();
                }
                zip.finish().unwrap();
            }
            bytes::Bytes::from(buf)
        }
        assert!(unpack_workspace_zip(pack(&[("../private.txt", b"leak")])).is_err());
        assert!(unpack_workspace_zip(pack(&[("/root.txt", b"leak")])).is_err());
        assert!(unpack_workspace_zip(pack(&[("safe\\..\\bad.txt", b"leak")])).is_err());
        // Distinct ZIP entry names can collide after separator normalization.
        assert!(unpack_workspace_zip(pack(&[("a\\b.txt", b"one"), ("a/b.txt", b"two")])).is_err());
        assert!(unpack_workspace_zip(pack(&[("./docs/a.txt", b"safe")])).is_ok());
    }
}

#[cfg(test)]
mod permission_tests {
    use super::*;
    use crate::database::ChatImageScope;
    use warp::Filter;

    /// Fetch a chat image as one session. The router is rebuilt per call:
    /// building a filter is cheap and it keeps the assertions one line each.
    async fn read_image(db: &Database, token: &str, id: i64) -> StatusCode {
        let api = routes(db.clone(), Default::default(), Default::default(), None)
            .recover(crate::auth::handle_rejection);
        warp::test::request()
            .method("GET")
            .path(&format!("/chat-image/{id}"))
            .header("cookie", format!("authpad_session={token}"))
            .reply(&api)
            .await
            .status()
    }

    #[tokio::test]
    async fn org_admin_moderates_only_own_org_and_owner_can_transfer_across_orgs() {
        let tmp = tempfile::NamedTempFile::new().unwrap();
        let db = Database::new(&format!("sqlite://{}", tmp.path().display())).await.unwrap();
        db.create_user_if_absent("owner", "Owner", "hash", "root", None).await.unwrap();
        let owner = db.get_user_by_email("owner").await.unwrap().unwrap();
        let first = db.create_org("First", "first", 1).await.unwrap();
        let second = db.create_org("Second", "second", 1).await.unwrap();
        db.create_user_if_absent("admin1", "Admin 1", "hash", "admin", Some(first.id)).await.unwrap();
        db.create_user_if_absent("admin2", "Admin 2", "hash", "admin", Some(second.id)).await.unwrap();
        let admin1 = db.get_user_by_email("admin1").await.unwrap().unwrap();
        let group1 = db.create_group(first.id, "First group", owner.id, 1, "group").await.unwrap();
        let group2 = db.create_group(second.id, "Second group", owner.id, 1, "group").await.unwrap();
        let ws1 = db.create_workspace(group1.id, "Source", owner.id, 1).await.unwrap();
        let ws2 = db.create_workspace(group2.id, "Target", owner.id, 1).await.unwrap();
        let file = db.create_file(ws1.id, "docs/start.txt", "original-doc", "text", None, 1).await.unwrap();
        db.create_message(group1.id, owner.id, "Keep me", 1).await.unwrap();
        let msg = db.group_last_msg(group1.id).await.unwrap().unwrap().0;
        for (email, token) in [("owner", "owner-token"), ("admin1", "first-token"), ("admin2", "second-token")] {
            let user = db.get_user_by_email(email).await.unwrap().unwrap();
            db.create_session(token, user.id, now_secs() + 3600).await.unwrap();
        }
        let api = routes(db.clone(), Default::default(), Default::default(), None)
            .recover(crate::auth::handle_rejection);
        let forbidden = warp::test::request().method("DELETE").path(&format!("/chat/{msg}"))
            .header("cookie", "authpad_session=second-token").reply(&api).await;
        assert_eq!(forbidden.status(), StatusCode::FORBIDDEN);
        assert!(db.group_last_msg(group1.id).await.unwrap().is_some());
        let moderated = warp::test::request().method("DELETE").path(&format!("/chat/{msg}"))
            .header("cookie", "authpad_session=first-token").reply(&api).await;
        assert_eq!(moderated.status(), StatusCode::OK);
        assert!(db.group_last_msg(group1.id).await.unwrap().is_none());

        let body = json!({
            "target_workspace_id": ws2.id, "mode": "move", "on_conflict": "rename",
            "items": [{"id": file.id, "path": "docs/start.txt"}],
        });
        let forbidden = warp::test::request().method("POST").path("/files/transfer")
            .header("cookie", "authpad_session=first-token").json(&body).reply(&api).await;
        assert_eq!(forbidden.status(), StatusCode::FORBIDDEN);
        assert_eq!(db.get_file(file.id).await.unwrap().unwrap().workspace_id, ws1.id);
        let moved = warp::test::request().method("POST").path("/files/transfer")
            .header("cookie", "authpad_session=owner-token").json(&body).reply(&api).await;
        assert_eq!(moved.status(), StatusCode::OK);
        assert_eq!(db.get_file(file.id).await.unwrap().unwrap().workspace_id, ws2.id);
        assert!(ensure_ws(&db, &admin1, ws2.id).await.is_err());
    }

    // Synthetic room identities; exercise the actual workspace filter and
    // cookie authorization, not a mock of the membership lifecycle.
    async fn membership_fixture() -> (tempfile::NamedTempFile, Database, Group, Group, Vec<User>) {
        let tmp = tempfile::NamedTempFile::new().unwrap();
        let db = Database::new(&format!("sqlite://{}", tmp.path().display())).await.unwrap();
        let org = db.create_org("Example", "example", 1).await.unwrap();
        let other_org = db.create_org("Foreign", "foreign", 1).await.unwrap();
        let mut users = Vec::new();
        for (name, role, org_id) in [
            ("root", "root", None),
            ("alice", "user", Some(org.id)),
            ("bob", "user", Some(org.id)),
            ("carol", "user", Some(org.id)),
            ("outside", "user", Some(org.id)),
            ("admin", "admin", Some(org.id)),
            ("foreign", "admin", Some(other_org.id)),
        ] {
            db.create_user_if_absent(name, name, "fixture-hash", role, org_id).await.unwrap();
            let user = db.get_user_by_email(name).await.unwrap().unwrap();
            db.create_session(&format!("fixture-{name}"), user.id, now_secs()+3600).await.unwrap();
            users.push(user);
        }
        let group = db.create_group(org.id, "Room", users[1].id, 1, "group").await.unwrap();
        db.add_group_member(group.id, users[2].id, "member").await.unwrap();
        db.add_group_member(group.id, users[3].id, "member").await.unwrap();
        let personal = db.create_group(org.id, "Personal", users[1].id, 1, "personal").await.unwrap();
        (tmp,db,group,personal,users)
    }

    // Pause the actual bounded request stream after the early with_auth
    // filter has admitted it, so logout/membership changes are deterministic.
    async fn paused_chat_write(
        db: Database, method: &str, path: String, token: &str, payload: Vec<u8>,
    ) -> (tokio::sync::oneshot::Sender<()>, tokio::task::JoinHandle<warp::http::Response<Body>>) {
        use std::time::Duration;
        use tokio::sync::oneshot;
        use warp::hyper::service::Service;
        let (notify, polled) = oneshot::channel();
        let (release, resume) = oneshot::channel();
        let content_length = payload.len();
        let body = Body::wrap_stream(futures::stream::once(async move {
            notify.send(()).unwrap();
            resume.await.unwrap();
            Ok::<_, std::io::Error>(bytes::Bytes::from(payload))
        }));
        let request = warp::http::Request::builder().method(method).uri(path)
            .header("cookie", format!("authpad_session={token}"))
            .header("content-type", "application/json")
            .header("content-length", content_length.to_string())
            .body(body).unwrap();
        let mut service = warp::service(routes(db, Default::default(), Default::default(), None)
            .recover(crate::auth::handle_rejection));
        let writer = tokio::spawn(async move { service.call(request).await.unwrap() });
        tokio::time::timeout(Duration::from_secs(10), polled).await.unwrap().unwrap();
        (release, writer)
    }

    #[tokio::test]
    async fn streamed_chat_writes_refuse_the_exact_cookie_revoked_during_body_read() {
        let (_tmp, db, group, _, users) = membership_fixture().await;
        let org = group.org_id;
        let (alice, bob) = (users[1].id, users[2].id);
        db.create_message(group.id, alice, "group original", 1).await.unwrap();
        db.create_dm(org, alice, bob, "dm original", 1).await.unwrap();
        let group_msg = db.list_messages(group.id, 10).await.unwrap()[0].id;
        let dm_msg = db.list_dm(org, alice, bob, 10).await.unwrap()[0].id;
        let paths = [
            ("POST", format!("/chat?group_id={}", group.id)),
            ("POST", format!("/dm?with={bob}&org={org}")),
            ("PATCH", format!("/chat/{group_msg}")),
            ("PATCH", format!("/dm/{dm_msg}")),
        ];
        for (i, (method, path)) in paths.into_iter().enumerate() {
            let token = format!("fixture-chat-late-{i}");
            db.create_session(&token, alice, now_secs()+3600).await.unwrap();
            let (release, writer) = paused_chat_write(
                db.clone(), method, path, &token, br#"{"body":"must not commit"}"#.to_vec(),
            ).await;
            // Body polling proves the old cookie had been admitted. Revoke
            // precisely that session, leaving the user's other login intact.
            db.delete_session(&token).await.unwrap();
            assert!(db.get_session_user(&token, now_secs()).await.unwrap().is_none());
            assert!(db.get_session_user("fixture-alice", now_secs()).await.unwrap().is_some());
            assert_eq!(finish_workspace_ingress(release, writer).await, StatusCode::UNAUTHORIZED);
        }
        let group_rows = db.list_messages(group.id, 10).await.unwrap();
        let dm_rows = db.list_dm(org, alice, bob, 10).await.unwrap();
        assert_eq!(group_rows.len(), 1);
        assert_eq!(dm_rows.len(), 1);
        assert_eq!(group_rows[0].body, "group original");
        assert_eq!(dm_rows[0].body, "dm original");
        assert!(group_rows[0].edited_at.is_none());
        assert!(dm_rows[0].edited_at.is_none());

        // An independent current cookie is still authorized to write.
        let (release, writer) = paused_chat_write(
            db.clone(), "POST", format!("/chat?group_id={}", group.id), "fixture-alice",
            br#"{"body":"current session write"}"#.to_vec(),
        ).await;
        assert_eq!(finish_workspace_ingress(release, writer).await, StatusCode::OK);
        let rows = db.list_messages(group.id, 10).await.unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[1].body, "current session write");
    }

    #[tokio::test]
    async fn streamed_group_post_and_edit_refuse_stale_positive_membership() {
        use std::time::Duration;
        let (_tmp, db, group, _, users) = membership_fixture().await;
        let bob = users[2].id;
        db.create_message(group.id, bob, "original member message", 1).await.unwrap();
        let message = db.list_messages(group.id, 10).await.unwrap()[0].id;
        let paths = [
            ("POST", format!("/chat?group_id={}", group.id)),
            ("PATCH", format!("/chat/{message}")),
        ];
        for (i, (method, path)) in paths.into_iter().enumerate() {
            if i != 0 { db.add_group_member(group.id, bob, "member").await.unwrap(); }
            assert!(db.is_group_member(group.id, bob).await.unwrap());
            let (release, writer) = paused_chat_write(
                db.clone(), method, path, "fixture-bob", br#"{"body":"revoked member text"}"#.to_vec(),
            ).await;
            {
                let _gate = tokio::time::timeout(Duration::from_secs(10), crate::access_gate().write())
                    .await.unwrap();
                // Deliberately model a stale cache across removal. A normal
                // removal invalidates it, but fresh membership must not rely
                // on the old positive result regardless.
                sqlx::query("DELETE FROM group_member WHERE group_id=?1 AND user_id=?2")
                    .bind(group.id).bind(bob).execute(db.write()).await.unwrap();
            }
            assert!(db.is_group_member(group.id, bob).await.unwrap(), "fixture requires stale positive membership");
            assert!(db.get_session_user("fixture-bob", now_secs()).await.unwrap().is_some());
            assert_eq!(finish_workspace_ingress(release, writer).await, StatusCode::FORBIDDEN);
        }
        let rows = db.list_messages(group.id, 10).await.unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].body, "original member message");
        assert!(rows[0].edited_at.is_none());
    }

    #[tokio::test]
    async fn chat_wire_rejects_declared_and_streamed_oversize_before_mutation() {
        use std::sync::{Arc, atomic::{AtomicBool, Ordering}};
        use std::task::Poll;
        use std::time::Duration;
        use warp::hyper::service::Service;
        let (_tmp, db, group, _, users) = membership_fixture().await;
        let org = group.org_id;
        let (alice, bob) = (users[1].id, users[2].id);
        db.create_message(group.id, alice, "group original", 1).await.unwrap();
        db.create_dm(org, alice, bob, "dm original", 1).await.unwrap();
        let group_msg = db.list_messages(group.id, 10).await.unwrap()[0].id;
        let dm_msg = db.list_dm(org, alice, bob, 10).await.unwrap()[0].id;
        let paths = [
            ("POST", format!("/chat?group_id={}", group.id)),
            ("POST", format!("/dm?with={bob}&org={org}")),
            ("PATCH", format!("/chat/{group_msg}")),
            ("PATCH", format!("/dm/{dm_msg}")),
        ];
        let mut service = warp::service(routes(db.clone(), Default::default(), Default::default(), None)
            .recover(crate::auth::handle_rejection));
        let max = chat_wire::MAX_CHAT_WIRE_BYTES;
        for (method, path) in &paths {
            // Known oversized body: the stream must not even be polled.
            // Authentication still runs before body admission.
            for authenticated in [true, false] {
                let polled = Arc::new(AtomicBool::new(false));
                let did_poll = Arc::clone(&polled);
                let body = Body::wrap_stream(futures::stream::poll_fn(move |_| {
                    did_poll.store(true, Ordering::SeqCst);
                    Poll::<Option<Result<bytes::Bytes, std::io::Error>>>::Pending
                }));
                let mut request = warp::http::Request::builder().method(*method).uri(path.as_str())
                    .header("content-type", "application/json")
                    .header("content-length", (max + 1).to_string());
                if authenticated { request = request.header("cookie", "authpad_session=fixture-alice"); }
                let response = tokio::time::timeout(Duration::from_secs(10), service.call(request.body(body).unwrap()))
                    .await.unwrap().unwrap();
                assert_eq!(response.status(), if authenticated {
                    StatusCode::PAYLOAD_TOO_LARGE
                } else { StatusCode::UNAUTHORIZED });
                assert!(!polled.load(Ordering::SeqCst), "body was polled for {method} {path}");
            }

            // Count actual streamed bytes regardless of the declared length.
            // The mismatched known length is possible for a direct Service
            // call (HTTP transport normally enforces framing); missing length
            // is normal for streaming/proxied bodies.
            for declared in [None, Some("1")] {
                let body = Body::wrap_stream(futures::stream::iter([
                    Ok::<_, std::io::Error>(bytes::Bytes::from(vec![b'x'; max / 2])),
                    Ok(bytes::Bytes::from(vec![b'x'; max / 2])),
                    Ok(bytes::Bytes::from_static(b"x")),
                ]));
                let mut request = warp::http::Request::builder().method(*method).uri(path.as_str())
                    .header("cookie", "authpad_session=fixture-alice")
                    .header("content-type", "application/json");
                if let Some(length) = declared { request = request.header("content-length", length); }
                let response = service.call(request.body(body).unwrap()).await.unwrap();
                assert_eq!(response.status(), StatusCode::PAYLOAD_TOO_LARGE);
            }
            let incomplete = Body::wrap_stream(futures::stream::iter([
                Ok::<_, std::io::Error>(bytes::Bytes::from_static(br#"{"body":"#)),
                Err(std::io::Error::new(std::io::ErrorKind::UnexpectedEof, "fixture disconnect")),
            ]));
            let request = warp::http::Request::builder().method(*method).uri(path.as_str())
                .header("cookie", "authpad_session=fixture-alice")
                .header("content-type", "application/json").body(incomplete).unwrap();
            assert_eq!(service.call(request).await.unwrap().status(), StatusCode::BAD_REQUEST);
        }
        // All request bodies were invalid or over-budget, no rows touched.
        let group_rows = db.list_messages(group.id, 10).await.unwrap();
        let dm_rows = db.list_dm(org, alice, bob, 10).await.unwrap();
        assert_eq!(group_rows.len(), 1);
        assert_eq!(dm_rows.len(), 1);
        assert_eq!(group_rows[0].body, "group original");
        assert_eq!(dm_rows[0].body, "dm original");
        assert!(group_rows[0].edited_at.is_none());
        assert!(dm_rows[0].edited_at.is_none());
    }

    #[tokio::test]
    async fn bounded_chat_routes_accept_worst_case_encrypted_valid_message_and_edit() {
        use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
        use warp::hyper::service::Service;
        let (_tmp, db, group, _, users) = membership_fixture().await;
        let org = group.org_id;
        let (alice, bob) = (users[1].id, users[2].id);
        let client = p256::SecretKey::random(&mut rand::thread_rng());
        let epk = B64.encode(client.public_key().to_sec1_bytes());
        let first = "\u{0001}".repeat(8000);
        let changed = "\u{0002}".repeat(8000);
        let make_envelope = |text: &str| {
            let plain = serde_json::to_vec(&json!({"body":text})).unwrap();
            assert_eq!(plain.len(), 48_011); // six escaped JSON bytes per original byte
            let envelope = serde_json::to_vec(&crypto::keys().seal(&epk, &plain).unwrap()).unwrap();
            assert_eq!(envelope.len(), 64_069); // actual GCM tag, base64 and JSON
            assert!(envelope.len() <= chat_wire::MAX_CHAT_WIRE_BYTES);
            envelope
        };
        let original = make_envelope(&first);
        let edited = make_envelope(&changed);
        let mut service = warp::service(routes(db.clone(), Default::default(), Default::default(), None)
            .recover(crate::auth::handle_rejection));
        // A normal browser supplies a known-length encrypted request. A
        // proxied/streaming POST without the header is accepted as well.
        for (path, known) in [
            (format!("/chat?group_id={}", group.id), true),
            (format!("/dm?with={bob}&org={org}"), false),
        ] {
            let mut req = warp::http::Request::builder().method("POST").uri(path)
                .header("cookie", "authpad_session=fixture-alice")
                .header("content-type", "application/json")
                .header("x-cortex-epk", epk.as_str());
            if known { req = req.header("content-length", original.len().to_string()); }
            let res = service.call(req.body(Body::from(original.clone())).unwrap()).await.unwrap();
            assert_eq!(res.status(), StatusCode::OK);
            let payload = warp::hyper::body::to_bytes(res.into_body()).await.unwrap();
            let sealed: crypto::Envelope = serde_json::from_slice(&payload).unwrap();
            let receipt: serde_json::Value = serde_json::from_slice(&crypto::keys().open(&epk, &sealed).unwrap()).unwrap();
            assert_eq!(receipt, json!({"ok":true}));
        }
        let group_rows = db.list_messages(group.id, 10).await.unwrap();
        let dm_rows = db.list_dm(org, alice, bob, 10).await.unwrap();
        assert_eq!(group_rows.len(), 1);
        assert_eq!(dm_rows.len(), 1);
        assert_eq!(group_rows[0].body, first);
        assert_eq!(dm_rows[0].body, first);

        for (path, known) in [
            (format!("/chat/{}", group_rows[0].id), false),
            (format!("/dm/{}", dm_rows[0].id), true),
        ] {
            let mut req = warp::http::Request::builder().method("PATCH").uri(path)
                .header("cookie", "authpad_session=fixture-alice")
                .header("content-type", "application/json")
                .header("x-cortex-epk", epk.as_str());
            if known { req = req.header("content-length", edited.len().to_string()); }
            let res = service.call(req.body(Body::from(edited.clone())).unwrap()).await.unwrap();
            assert_eq!(res.status(), StatusCode::OK);
            let payload = warp::hyper::body::to_bytes(res.into_body()).await.unwrap();
            let sealed: crypto::Envelope = serde_json::from_slice(&payload).unwrap();
            let receipt: serde_json::Value = serde_json::from_slice(&crypto::keys().open(&epk, &sealed).unwrap()).unwrap();
            assert_eq!(receipt, json!({"ok":true}));
        }
        let group_rows = db.list_messages(group.id, 10).await.unwrap();
        let dm_rows = db.list_dm(org, alice, bob, 10).await.unwrap();
        assert_eq!(group_rows.len(), 1);
        assert_eq!(dm_rows.len(), 1);
        assert_eq!(group_rows[0].body, changed);
        assert_eq!(dm_rows[0].body, changed);
        assert!(group_rows[0].edited_at.is_some());
        assert!(dm_rows[0].edited_at.is_some());
    }

    #[tokio::test]
    async fn chat_wire_limit_accepts_exact_boundary_for_plain_json() {
        let (_tmp, db, group, _, _) = membership_fixture().await;
        let mut payload = br#"{"body":"boundary fixture"}"#.to_vec();
        payload.resize(chat_wire::MAX_CHAT_WIRE_BYTES, b' ');
        let api = routes(db.clone(), Default::default(), Default::default(), None)
            .recover(crate::auth::handle_rejection);
        let res = warp::test::request().method("POST").path(&format!("/chat?group_id={}", group.id))
            .header("cookie", "authpad_session=fixture-alice")
            .header("content-type", "application/json")
            .body(payload).reply(&api).await;
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(db.list_messages(group.id, 10).await.unwrap()[0].body, "boundary fixture");
    }

    fn ingress_multipart(name: &str, text: &str) -> Vec<u8> {
        format!(
            "--fixture-boundary\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{name}\"\r\nContent-Type: text/plain\r\n\r\n{text}\r\n--fixture-boundary--\r\n"
        ).into_bytes()
    }

    fn ingress_zip(name: &str, content: &[u8]) -> Vec<u8> {
        use std::io::Write as _;
        let mut bytes = Vec::new();
        let mut zip = zip::ZipWriter::new(std::io::Cursor::new(&mut bytes));
        zip.start_file(name, zip::write::SimpleFileOptions::default()).unwrap();
        zip.write_all(content).unwrap();
        zip.finish().unwrap();
        bytes
    }

    // Use the actual Warp route service and a streaming HTTP request body.
    // The first body poll proves the admission filter ran; pause there so
    // permission/session changes are deterministic, not sleep-based races.
    async fn paused_workspace_ingress(
        db: Database, path: String, who: &str, content_type: &str, payload: Vec<u8>,
    ) -> (tokio::sync::oneshot::Sender<()>, tokio::task::JoinHandle<warp::http::Response<Body>>) {
        use std::time::Duration;
        use tokio::sync::oneshot;
        use warp::hyper::service::Service;

        let (notify, polled) = oneshot::channel();
        let (release, resume) = oneshot::channel();
        let content_length = payload.len();
        let body = Body::wrap_stream(futures::stream::once(async move {
            notify.send(()).unwrap();
            resume.await.unwrap();
            Ok::<_, std::io::Error>(bytes::Bytes::from(payload))
        }));
        let request = warp::http::Request::builder()
            .method("POST")
            .uri(path)
            .header("cookie", format!("authpad_session=fixture-{who}"))
            .header("content-type", content_type)
            .header("content-length", content_length.to_string())
            .body(body)
            .unwrap();
        let mut service = warp::service(routes(db, Default::default(), Default::default(), None)
            .recover(crate::auth::handle_rejection));
        let writer = tokio::spawn(async move { service.call(request).await.unwrap() });
        tokio::time::timeout(Duration::from_secs(10), polled).await.unwrap().unwrap();
        (release, writer)
    }

    async fn finish_workspace_ingress(
        release: tokio::sync::oneshot::Sender<()>,
        writer: tokio::task::JoinHandle<warp::http::Response<Body>>,
    ) -> StatusCode {
        release.send(()).unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(10), writer)
            .await.unwrap().unwrap().status()
    }

    #[tokio::test]
    async fn workspace_ingress_accepts_current_upload_and_zip() {
        let (_tmp, db, group, _, users) = membership_fixture().await;
        let ws = db.create_workspace(group.id, "Ingress", users[1].id, 1).await.unwrap();

        let (release, writer) = paused_workspace_ingress(
            db.clone(), format!("/files/upload?workspace_id={}", ws.id), "bob",
            "multipart/form-data; boundary=fixture-boundary",
            ingress_multipart("upload.txt", "actual upload"),
        ).await;
        assert_eq!(finish_workspace_ingress(release, writer).await, StatusCode::OK);

        let (release, writer) = paused_workspace_ingress(
            db.clone(), format!("/workspaces/{}/import", ws.id), "bob",
            "application/zip", ingress_zip("zip.txt", b"actual import"),
        ).await;
        assert_eq!(finish_workspace_ingress(release, writer).await, StatusCode::OK);

        let files = db.list_files(ws.id).await.unwrap();
        assert_eq!(files.len(), 2);
        for (path, expected) in [("upload.txt", "actual upload"), ("zip.txt", "actual import")] {
            let file = files.iter().find(|file| file.path == path).unwrap();
            assert_eq!(db.load(&file.doc_id).await.unwrap().text, expected);
        }
    }

    #[tokio::test]
    async fn multipart_ingress_denies_membership_removed_while_receiving() {
        let (_tmp, db, group, _, users) = membership_fixture().await;
        let ws = db.create_workspace(group.id, "Ingress", users[1].id, 1).await.unwrap();
        let (release, writer) = paused_workspace_ingress(
            db.clone(), format!("/files/upload?workspace_id={}", ws.id), "bob",
            "multipart/form-data; boundary=fixture-boundary",
            ingress_multipart("late.txt", "must not be stored"),
        ).await;

        let api = routes(db.clone(), Default::default(), Default::default(), None)
            .recover(crate::auth::handle_rejection);
        let revoke = membership_request(
            "DELETE", &format!("/groups/{}/members/{}", group.id, users[2].id), "alice",
        ).reply(&api);
        // Revocation must complete while the body is paused: no access gate
        // may be held across the client-controlled input wait.
        let result = tokio::time::timeout(std::time::Duration::from_secs(10), revoke)
            .await.unwrap();
        assert_eq!(result.status(), StatusCode::OK);
        assert_eq!(finish_workspace_ingress(release, writer).await, StatusCode::FORBIDDEN);
        assert!(db.list_files(ws.id).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn zip_ingress_denies_session_revoked_while_receiving() {
        let (_tmp, db, group, _, users) = membership_fixture().await;
        let ws = db.create_workspace(group.id, "Ingress", users[1].id, 1).await.unwrap();
        let (release, writer) = paused_workspace_ingress(
            db.clone(), format!("/workspaces/{}/import", ws.id), "bob",
            "application/zip", ingress_zip("late.txt", b"must not be stored"),
        ).await;

        let auth = crate::auth::routes(db.clone()).recover(crate::auth::handle_rejection);
        let logout = membership_request("POST", "/logout", "bob").reply(&auth);
        assert_eq!(tokio::time::timeout(std::time::Duration::from_secs(10), logout)
            .await.unwrap().status(), StatusCode::OK);
        // The user's new session is valid but cannot revive the old request.
        db.create_session("replacement-ingress", users[2].id, now_secs() + 3600).await.unwrap();
        assert_eq!(finish_workspace_ingress(release, writer).await, StatusCode::UNAUTHORIZED);
        assert!(db.list_files(ws.id).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn workspace_ingress_does_not_follow_a_new_group_audience() {
        let (_tmp, db, group, _, users) = membership_fixture().await;
        let ws = db.create_workspace(group.id, "Ingress", users[1].id, 1).await.unwrap();
        // Bob can access both groups. Moving this workspace nevertheless
        // changes the audience relative to the upload's admission snapshot.
        let other = db.create_group(group.org_id, "Everyone", users[1].id, 1, "org").await.unwrap();
        let (release, writer) = paused_workspace_ingress(
            db.clone(), format!("/workspaces/{}/import", ws.id), "bob",
            "application/zip", ingress_zip("late.txt", b"must not be shared"),
        ).await;
        {
            let _gate = tokio::time::timeout(
                std::time::Duration::from_secs(10), crate::access_gate().write()
            ).await.unwrap();
            db.move_workspace_to_group(&ws, other.id).await.unwrap();
        }
        assert_eq!(finish_workspace_ingress(release, writer).await, StatusCode::FORBIDDEN);
        assert!(db.list_files(ws.id).await.unwrap().is_empty());
    }

    fn membership_request(method:&str,path:&str,who:&str) -> warp::test::RequestBuilder {
        warp::test::request().method(method).path(path)
            .header("cookie",format!("authpad_session=fixture-{who}"))
            .header("x-cortex-membership-action","1")
    }

    fn handoff_request(group:i64, who:&str, expected:i64, target:i64) -> warp::test::RequestBuilder {
        membership_request("POST",&format!("/groups/{group}/owner"),who)
            .json(&json!({"user_id":target,"expected_owner_id":expected}))
    }

    #[tokio::test]
    async fn overview_preserves_current_scope_read_markers_and_current_dm_peers() {
        let (_tmp, db, group, personal, users) = membership_fixture().await;
        let org = group.org_id;
        let alice = users[1].id;
        let bob = users[2].id;
        let carol = users[3].id;
        let foreign_org = users[6].org_id.unwrap();
        let public = db.create_group(org, "Everyone", alice, 1, "org").await.unwrap();
        db.create_message(group.id, alice, "earlier group message", 1).await.unwrap();
        let earlier = db.group_last_msg(group.id).await.unwrap().unwrap().0;
        db.create_message(group.id, alice, "latest group message", 2).await.unwrap();
        db.create_message(personal.id, alice, "personal preview", 1).await.unwrap();
        db.create_dm(org, alice, bob, "valid peer earlier", 1).await.unwrap();
        let read_dm = db.dm_overview(org, bob).await.unwrap()[0].1;
        db.create_dm(org, alice, bob, "valid peer latest", 2).await.unwrap();
        db.create_dm(org, bob, carol, "former peer outgoing", 3).await.unwrap();
        db.create_dm(org, carol, bob, "former peer incoming", 4).await.unwrap();
        db.create_dm(org, users[0].id, bob, "root peer not in org", 5).await.unwrap();
        // The old pair has history, but opening that DM is no longer allowed.
        assert!(db.admin_update_user(carol, None, None, None, Some(Some(foreign_org)), None)
            .await.unwrap());
        let api = routes(db.clone(), Default::default(), Default::default(), None)
            .recover(crate::auth::handle_rejection);
        let body = json!({
            "group_id": group.id, "org": foreign_org,
            "group_read": HashMap::from([(group.id, earlier)]),
            "dm_read": HashMap::from([(alice, read_dm)]),
        });
        let response = membership_request("POST", "/chat/overview", "bob")
            .json(&body).reply(&api).await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()["cache-control"], "no-store");
        let shown: serde_json::Value = serde_json::from_slice(response.body()).unwrap();
        assert_eq!(shown["gs"]["body"], "latest group message");
        assert_eq!(shown["gs"]["unread"], 1);
        let groups = shown["gss"].as_array().unwrap();
        assert_eq!(groups.len(), 2);
        assert!(groups.iter().any(|g| g["group_id"] == public.id && g["last_id"] == 0));
        assert!(groups.iter().any(|g| g["group_id"] == group.id && g["unread"] == 1));
        let peers = shown["dms"].as_array().unwrap();
        assert_eq!(peers.len(), 1);
        assert_eq!(peers[0]["peer_id"], alice);
        assert_eq!(peers[0]["body"], "valid peer latest");
        assert_eq!(peers[0]["unread"], 1);
        let again = membership_request("POST", "/chat/overview", "bob")
            .json(&body).reply(&api).await;
        assert_eq!(again.status(), StatusCode::OK);
        assert_eq!(serde_json::from_slice::<serde_json::Value>(again.body()).unwrap(), shown,
            "overview is read-only; repeating the same read markers must not change counts");

        // Root and the organization administrator retain their existing
        // access to all three groups; normal members cannot select personal
        // threads not owned by them.
        for who in ["root", "admin"] {
            let response = membership_request("POST", "/chat/overview", who)
                .json(&json!({"group_id": personal.id, "org": org})).reply(&api).await;
            assert_eq!(response.status(), StatusCode::OK);
            let shown: serde_json::Value = serde_json::from_slice(response.body()).unwrap();
            assert_eq!(shown["gs"]["body"], "personal preview");
            assert_eq!(shown["gss"].as_array().unwrap().len(), 3);
            if who == "root" {
                let peers = shown["dms"].as_array().unwrap();
                assert_eq!(peers.len(), 1);
                assert_eq!(peers[0]["peer_id"], bob);
            }
        }
        // A root-level overview without an organization retains the
        // explicitly selected accessible group, but has no organization list.
        let global = membership_request("POST", "/chat/overview", "root")
            .json(&json!({"group_id": personal.id})).reply(&api).await;
        assert_eq!(global.status(), StatusCode::OK);
        let global: serde_json::Value = serde_json::from_slice(global.body()).unwrap();
        assert_eq!(global["gs"]["body"], "personal preview");
        assert!(global["gss"].as_array().unwrap().is_empty());
        assert!(global["dms"].as_array().unwrap().is_empty());
        let denied = membership_request("POST", "/chat/overview", "bob")
            .json(&json!({"group_id": personal.id})).reply(&api).await;
        assert_eq!(denied.status(), StatusCode::OK);
        assert!(serde_json::from_slice::<serde_json::Value>(denied.body()).unwrap()["gs"].is_null());
    }

    #[tokio::test]
    async fn overview_rechecks_group_membership_after_waiting_for_scope_changes() {
        let (_tmp, db, group, _, users) = membership_fixture().await;
        let bob = users[2].id;
        db.create_message(group.id, users[1].id, "shared preview", 1).await.unwrap();
        let api = routes(db.clone(), Default::default(), Default::default(), None)
            .recover(crate::auth::handle_rejection);
        assert!(db.is_group_member(group.id, bob).await.unwrap());
        let gate = crate::access_gate().write().await;
        let queued = membership_request("POST", "/chat/overview", "bob")
            .json(&json!({"group_id": group.id})).reply(&api);
        tokio::pin!(queued);
        assert!(futures::poll!(&mut queued).is_pending());
        // Model a stale positive cache answer from a previous authorization
        // lookup; the overview's current read must consult durable scope.
        sqlx::query("DELETE FROM group_member WHERE group_id=? AND user_id=?")
            .bind(group.id).bind(bob).execute(db.write()).await.unwrap();
        assert!(db.is_group_member(group.id, bob).await.unwrap());
        drop(gate);
        let response = queued.await;
        assert_eq!(response.status(), StatusCode::OK);
        let shown: serde_json::Value = serde_json::from_slice(response.body()).unwrap();
        assert!(shown["gs"].is_null());
        assert!(shown["gss"].as_array().unwrap().is_empty());
        let unknown = membership_request("POST", "/chat/overview", "bob")
            .json(&json!({"group_id": -1})).reply(&api).await;
        assert_eq!(serde_json::from_slice::<serde_json::Value>(unknown.body()).unwrap(), shown);
    }

    #[tokio::test]
    async fn overview_rejects_revoked_cookie_and_uses_only_the_current_organization() {
        let (_tmp, db, group, _, users) = membership_fixture().await;
        let admin = users[5].id;
        let foreign_org = users[6].org_id.unwrap();
        let foreign = db.create_group(foreign_org, "Other Org", users[6].id, 1, "org").await.unwrap();
        db.create_message(group.id, users[1].id, "old organization preview", 1).await.unwrap();
        db.create_dm(group.org_id, users[1].id, admin, "old organization dm", 1).await.unwrap();
        assert!(db.get_session_user("fixture-admin", now_secs()).await.unwrap().is_some());
        let api = routes(db.clone(), Default::default(), Default::default(), None)
            .recover(crate::auth::handle_rejection);
        let gate = crate::access_gate().write().await;
        let waiting = membership_request("POST", "/chat/overview", "admin")
            .json(&json!({"group_id": group.id, "org": group.org_id})).reply(&api);
        tokio::pin!(waiting);
        assert!(futures::poll!(&mut waiting).is_pending());
        assert!(db.admin_update_user(admin, None, None, None, Some(Some(foreign_org)), None)
            .await.unwrap());
        drop(gate);
        assert_eq!(waiting.await.status(), StatusCode::UNAUTHORIZED);
        db.create_session("fixture-moved", admin, now_secs()+3600).await.unwrap();
        let response = membership_request("POST", "/chat/overview", "moved")
            .json(&json!({"group_id": group.id, "org": group.org_id})).reply(&api).await;
        assert_eq!(response.status(), StatusCode::OK);
        let shown: serde_json::Value = serde_json::from_slice(response.body()).unwrap();
        assert!(shown["gs"].is_null());
        let groups = shown["gss"].as_array().unwrap();
        assert_eq!(groups.len(), 1);
        assert_eq!(groups[0]["group_id"], foreign.id);
        assert!(shown["dms"].as_array().unwrap().is_empty());
    }

    #[tokio::test]
    async fn owner_handoff_is_scoped_atomic_and_previous_owner_can_leave_safely() {
        use std::sync::Arc;
        let (_tmp,db,group,personal,users)=membership_fixture().await;
        let alice=users[1].id;
        let bob=users[2].id;
        let carol=users[3].id;
        let outside=users[4].id;
        let foreign=users[6].id;
        let live:LiveDocs=Default::default();
        let boards:LiveBoards=Default::default();
        let ws=db.create_workspace(group.id,"Work",alice,1).await.unwrap();
        let file=db.create_file(ws.id,"note.md","membership-note","text",None,1).await.unwrap();
        let board_file=db.create_file(ws.id,"diagram.excalidraw","membership-board","text",None,1).await.unwrap();
        let pad=Arc::new(crate::rustpad::Rustpad::from(crate::database::PersistedDocument{
            text:"last live collaboration edit".to_owned(),language:None
        }));
        live.insert(file.doc_id.clone(),crate::Document::new(pad.clone(),None));
        boards.insert(board_file.id,Arc::new(crate::board::BoardHub::default()));
        let api=routes(db.clone(),live.clone(),boards.clone(),None).recover(crate::auth::handle_rejection);
        let accounts=crate::account::routes(db.clone(),live.clone(),boards.clone(),None)
            .recover(crate::auth::handle_rejection);
        let destination=users[6].org_id.unwrap();
        let blocked=membership_request("POST",&format!("/admin/users/{alice}"),"root")
            .json(&json!({"org_id":destination})).reply(&accounts).await;
        assert_eq!(blocked.status(),StatusCode::CONFLICT);
        assert!(String::from_utf8_lossy(blocked.body()).contains("transfer shared group ownership"));
        assert!(!pad.killed(),"a refused account move must not disconnect the room");
        // Even direct DB callers cannot bypass the ownership-in-org invariant.
        let refused=db.admin_update_user(alice,None,None,None,Some(Some(destination)),None).await;
        assert!(refused.unwrap_err().downcast_ref::<crate::database::GroupOwnershipHandoffRequired>().is_some());
        assert_eq!(db.user_org(alice).await.unwrap(),Some(group.org_id));
        // Being an ordinary group/workspace member, or a foreign admin, gives
        // no authority to dispossess the current owner. Target must already
        // be an enrolled, eligible user in the same organization.
        for (who,expected,target,status) in [
            ("bob",alice,carol,StatusCode::FORBIDDEN),
            ("foreign",alice,bob,StatusCode::FORBIDDEN),
            ("alice",alice,outside,StatusCode::CONFLICT),
            ("alice",alice,foreign,StatusCode::CONFLICT),
            ("alice",carol,bob,StatusCode::CONFLICT),
            ("alice",alice,alice,StatusCode::CONFLICT),
        ] {
            assert_eq!(handoff_request(group.id,who,expected,target).reply(&api).await.status(),status);
        }
        assert_eq!(handoff_request(personal.id,"alice",alice,bob).reply(&api).await.status(),StatusCode::BAD_REQUEST);
        assert_eq!(membership_request("POST",&format!("/groups/{}/leave",group.id),"alice").reply(&api).await.status(),StatusCode::CONFLICT);
        assert_eq!(membership_request("POST",&format!("/groups/{}/leave",group.id),"admin").reply(&api).await.status(),StatusCode::CONFLICT);
        let missing_marker=warp::test::request().method("POST").path(&format!("/groups/{}/owner",group.id))
            .header("cookie","authpad_session=fixture-alice")
            .json(&json!({"user_id":bob,"expected_owner_id":alice})).reply(&api).await;
        assert!(!missing_marker.status().is_success());
        assert_eq!(db.get_group(group.id).await.unwrap().unwrap().created_by,alice);
        let handed=handoff_request(group.id,"alice",alice,bob).reply(&api).await;
        assert_eq!(handed.status(),StatusCode::OK,"{:?}",handed.body());
        assert_eq!(db.get_group(group.id).await.unwrap().unwrap().created_by,bob);
        let roles:Vec<(i64,String)>=sqlx::query_as("SELECT user_id,role FROM group_member WHERE group_id=? ORDER BY user_id")
            .bind(group.id).fetch_all(db.read_only()).await.unwrap();
        assert_eq!(roles,vec![(alice,"member".to_owned()),(bob,"owner".to_owned()),(carol,"member".to_owned())]);
        assert!(db.is_group_member(group.id,alice).await.unwrap());
        assert!(!pad.killed(),"handoff preserves member access and live editors");
        let detail=membership_request("GET",&format!("/groups/{}",group.id),"alice").reply(&api).await;
        assert_eq!(detail.status(),StatusCode::OK);
        assert_eq!(serde_json::from_slice::<serde_json::Value>(detail.body()).unwrap()["group"]["created_by"],bob);
        assert_eq!(membership_request("POST",&format!("/groups/{}/members",group.id),"alice")
            .json(&json!({"user_id":outside})).reply(&api).await.status(),StatusCode::FORBIDDEN);
        assert_eq!(membership_request("DELETE",&format!("/groups/{}/members/{}",group.id,carol),"alice")
            .reply(&api).await.status(),StatusCode::FORBIDDEN);
        assert_eq!(membership_request("POST",&format!("/groups/{}/members",group.id),"bob")
            .json(&json!({"user_id":outside})).reply(&api).await.status(),StatusCode::OK);
        assert_eq!(membership_request("POST",&format!("/groups/{}/leave",group.id),"bob").reply(&api).await.status(),StatusCode::CONFLICT);
        // Prime the normal cached file authorization too, not only the fresh
        // group listing. A committed leave must revoke it on the real data path.
        assert_eq!(membership_request("GET",&format!("/files/{}/raw",file.id),"alice").reply(&api).await.status(),StatusCode::OK);
        // The previous owner has become a normal member. Their explicit leave
        // must disconnect stale live handles, flush edits, evict the whiteboard
        // relay, and refuse even a workspace they originally created.
        assert_eq!(membership_request("POST",&format!("/groups/{}/leave",group.id),"alice").reply(&api).await.status(),StatusCode::OK);
        assert!(!db.is_group_member(group.id,alice).await.unwrap());
        assert!(pad.killed());
        assert!(!live.contains_key(&file.doc_id));
        assert!(!boards.contains_key(&board_file.id));
        assert_eq!(db.load(&file.doc_id).await.unwrap().text,"last live collaboration edit");
        assert_eq!(membership_request("GET",&format!("/groups/{}",group.id),"alice").reply(&api).await.status(),StatusCode::FORBIDDEN);
        assert_eq!(membership_request("GET",&format!("/workspaces/{}",ws.id),"alice").reply(&api).await.status(),StatusCode::FORBIDDEN);
        assert_eq!(membership_request("GET",&format!("/workspaces/{}",ws.id),"bob").reply(&api).await.status(),StatusCode::OK);
        for route in ["raw","download"] {
            assert_eq!(membership_request("GET",&format!("/files/{}/{}",file.id,route),"alice").reply(&api).await.status(),StatusCode::FORBIDDEN);
        }
        assert_eq!(membership_request("GET",&format!("/files/{}/raw",file.id),"bob").reply(&api).await.status(),StatusCode::OK);
        // The explicit handoff removed the account-move blocker; ordinary
        // membership and scope rules still govern the new organization.
        let moved=membership_request("POST",&format!("/admin/users/{alice}"),"root")
            .json(&json!({"org_id":destination})).reply(&accounts).await;
        assert_eq!(moved.status(),StatusCode::OK,"{:?}",moved.body());
        assert_eq!(db.user_org(alice).await.unwrap(),Some(destination));
        assert_eq!(db.get_group(group.id).await.unwrap().unwrap().created_by,bob);
    }

    #[tokio::test]
    async fn concurrent_manager_handoffs_use_expected_owner_and_restore_revokes_membership_sessions() {
        let (_tmp,db,group,_,users)=membership_fixture().await;
        let alice=users[1].id;
        let bob=users[2].id;
        let carol=users[3].id;
        let outside=users[4].id;
        let api=routes(db.clone(),Default::default(),Default::default(),None).recover(crate::auth::handle_rejection);
        let (first,second)=tokio::join!(
            handoff_request(group.id,"admin",alice,bob).reply(&api),
            handoff_request(group.id,"root",alice,carol).reply(&api),
        );
        let statuses=[first.status(),second.status()];
        assert_eq!(statuses.iter().filter(|&&s| s==StatusCode::OK).count(),1);
        assert_eq!(statuses.iter().filter(|&&s| s==StatusCode::CONFLICT).count(),1);
        let winner=db.get_group(group.id).await.unwrap().unwrap().created_by;
        assert!(winner==bob||winner==carol);
        let owners:Vec<i64>=sqlx::query_scalar("SELECT user_id FROM group_member WHERE group_id=? AND role='owner'").bind(group.id)
            .fetch_all(db.read_only()).await.unwrap();
        assert_eq!(owners,vec![winner]);
        assert!(db.is_group_member(group.id,alice).await.unwrap());

        // Actually queue a request on the access gate, then replace the instance
        // with the same numeric identities and group IDs as the archive.
        // Authorization must resolve the live cookie after waiting.
        let snapshot=db.export_snapshot().await.unwrap();
        let mut restore:Vec<(String,Vec<serde_json::Value>)>=Database::MIGRATE_TABLES.iter()
            .map(|t|(t.to_string(),snapshot[*t].as_array().unwrap().clone())).collect();
        assert!(db.get_session_user("fixture-admin",now_secs()).await.unwrap().is_some());
        assert!(db.is_group_member(group.id,winner).await.unwrap());
        let next=if winner==bob {carol}else{bob};
        assert!(db.is_group_member(group.id,next).await.unwrap());
        // Restore the same IDs but remove the other original member. A fresh
        // session for that account must not inherit any pre-restore membership.
        restore.iter_mut().find(|(name,_)|name=="group_member").unwrap().1
            .retain(|row| row["group_id"]!=group.id || row["user_id"]!=next);
        let gate=crate::access_gate().write().await;
        let waiting=handoff_request(group.id,"admin",winner,next).reply(&api);
        tokio::pin!(waiting);
        assert!(futures::poll!(&mut waiting).is_pending());
        db.import_replace_all(&restore).await.unwrap();
        drop(gate);
        assert_eq!(waiting.await.status(),StatusCode::UNAUTHORIZED);
        assert_eq!(db.get_group(group.id).await.unwrap().unwrap().created_by,winner);
        let who=if winner==bob {"bob"}else{"carol"};
        assert_eq!(membership_request("GET",&format!("/groups/{}",group.id),who).reply(&api).await.status(),StatusCode::UNAUTHORIZED);
        assert_eq!(membership_request("POST",&format!("/groups/{}/members",group.id),"admin")
            .json(&json!({"user_id":outside})).reply(&api).await.status(),StatusCode::UNAUTHORIZED);
        assert_eq!(membership_request("DELETE",&format!("/groups/{}/members/{}",group.id,alice),"admin")
            .reply(&api).await.status(),StatusCode::UNAUTHORIZED);
        assert_eq!(membership_request("POST",&format!("/groups/{}/leave",group.id),"alice").reply(&api).await.status(),StatusCode::UNAUTHORIZED);
        assert!(db.is_group_member(group.id,alice).await.unwrap());
        assert!(!db.is_group_member(group.id,outside).await.unwrap());

        db.create_session(&format!("fixture-{who}"),winner,now_secs()+3600).await.unwrap();
        let removed_who=if next==bob {"bob"}else{"carol"};
        db.create_session(&format!("fixture-{removed_who}"),next,now_secs()+3600).await.unwrap();
        assert_eq!(membership_request("GET",&format!("/groups/{}",group.id),removed_who)
            .reply(&api).await.status(),StatusCode::FORBIDDEN);
        // The existing add/remove group API retains its original wire contract;
        // the explicit mutation marker is required only for handoff and leave.
        assert_eq!(warp::test::request().method("POST").path(&format!("/groups/{}/members",group.id))
            .header("cookie",format!("authpad_session=fixture-{who}"))
            .json(&json!({"user_id":outside})).reply(&api).await.status(),StatusCode::OK);
        assert_eq!(membership_request("DELETE",&format!("/groups/{}/members/{}",group.id,outside),who)
            .reply(&api).await.status(),StatusCode::OK);
        assert!(!db.is_group_member(group.id,outside).await.unwrap());
    }

    #[tokio::test]
    async fn an_already_authenticated_restore_requires_a_live_session_at_write_time() {
        let tmp = tempfile::NamedTempFile::new().unwrap();
        let db = Database::new(&format!("sqlite://{}", tmp.path().display())).await.unwrap();
        db.create_user_if_absent("owner", "Owner", "hash", "root", None).await.unwrap();
        let owner = db.get_user_by_email("owner").await.unwrap().unwrap();
        db.create_session("fixture-old-owner", owner.id, now_secs() + 3600).await.unwrap();
        // This models the account a queued request extracted before draining
        // its ZIP body and before the previous restore acquired the write gate.
        let previously_authenticated = db.get_session_user("fixture-old-owner", now_secs())
            .await.unwrap().unwrap();
        let snapshot = db.export_snapshot().await.unwrap();
        let rows: Vec<(String, Vec<serde_json::Value>)> = Database::MIGRATE_TABLES.iter()
            .map(|t| (t.to_string(), snapshot[*t].as_array().unwrap().clone())).collect();
        let archive = zip_manifest(&json!({"cortex_export": 1, "tables": snapshot})).unwrap();
        db.import_replace_all(&rows).await.unwrap();
        let denied = admin_import_all(
            previously_authenticated, Some("fixture-old-owner".into()),
            archive.clone().into(), db.clone(), Default::default(), Default::default(),
        ).await;
        match denied {
            Err(rejection) => assert!(rejection.find::<Unauthorized>().is_some()),
            Ok(_) => panic!("a revoked session reached the restore write path"),
        }

        db.create_session("fixture-current-owner", owner.id, now_secs() + 3600).await.unwrap();
        let api = routes(db.clone(), Default::default(), Default::default(), None)
            .recover(crate::auth::handle_rejection);
        let accepted = warp::test::request().method("POST").path("/admin/import-all")
            .header("cookie", "authpad_session=fixture-current-owner")
            .header("content-type", "application/zip").body(archive).reply(&api).await;
        assert_eq!(accepted.status(), StatusCode::OK, "{:?}", accepted.body());
        assert!(db.get_session_user("fixture-current-owner", now_secs()).await.unwrap().is_none());
    }

    #[tokio::test]
    async fn chat_images_are_readable_only_in_their_conversation() {
        let tmp = tempfile::NamedTempFile::new().unwrap();
        let db = Database::new(&format!("sqlite://{}", tmp.path().display())).await.unwrap();
        db.create_user_if_absent("owner", "Owner", "hash", "root", None).await.unwrap();
        let owner = db.get_user_by_email("owner").await.unwrap().unwrap();
        let org = db.create_org("First", "first", 1).await.unwrap();
        db.create_user_if_absent("admin", "Admin", "hash", "admin", Some(org.id)).await.unwrap();
        let team = db.create_group(org.id, "Team", owner.id, 1, "group").await.unwrap();
        for (email, name) in [("alice", "Alice"), ("bob", "Bob"), ("carol", "Carol")] {
            db.create_user_if_absent(email, name, "hash", "user", Some(org.id)).await.unwrap();
            let user = db.get_user_by_email(email).await.unwrap().unwrap();
            db.create_session(&format!("{email}-token"), user.id, now_secs() + 3600).await.unwrap();
            if email == "alice" {
                db.add_group_member(team.id, user.id, "member").await.unwrap();
            }
        }
        let admin = db.get_user_by_email("admin").await.unwrap().unwrap();
        db.create_session("admin-token", admin.id, now_secs() + 3600).await.unwrap();
        let alice = db.get_user_by_email("alice").await.unwrap().unwrap();
        let bob = db.get_user_by_email("bob").await.unwrap().unwrap();
        let scoped = |group: Option<i64>, dm: Option<i64>| ChatImageScope {
            group_id: group,
            dm_with: dm,
        };
        let team_img = db
            .create_chat_image(org.id, alice.id, scoped(Some(team.id), None), Some("image/png"), b"team", 1)
            .await
            .unwrap();
        let dm_img = db
            .create_chat_image(org.id, alice.id, scoped(None, Some(bob.id)), Some("image/png"), b"dm", 1)
            .await
            .unwrap();
        let draft_img = db
            .create_chat_image(org.id, alice.id, scoped(None, None), Some("image/png"), b"draft", 1)
            .await
            .unwrap();
        // The uploader and the channel's people see the group paste; the rest of
        // the org does not.
        assert_eq!(read_image(&db, "alice-token", team_img).await, StatusCode::OK);
        db.add_group_member(team.id, bob.id, "member").await.unwrap();
        assert_eq!(read_image(&db, "bob-token", team_img).await, StatusCode::OK);
        assert_eq!(read_image(&db, "admin-token", team_img).await, StatusCode::OK);
        assert_eq!(read_image(&db, "carol-token", team_img).await, StatusCode::FORBIDDEN);
        // A DM paste reaches its two participants only.
        assert_eq!(read_image(&db, "bob-token", dm_img).await, StatusCode::OK);
        assert_eq!(read_image(&db, "carol-token", dm_img).await, StatusCode::FORBIDDEN);
        assert_eq!(read_image(&db, "admin-token", dm_img).await, StatusCode::FORBIDDEN);
        // With no conversation at all only the uploader has it.
        assert_eq!(read_image(&db, "alice-token", draft_img).await, StatusCode::OK);
        assert_eq!(read_image(&db, "bob-token", draft_img).await, StatusCode::FORBIDDEN);
    }
}
