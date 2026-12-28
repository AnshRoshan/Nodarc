//! Conversation-bound attachment admission and delivery. The metadata and
//! current authorization are checked before opening stored content.
use super::{acting_org, err, now_secs, read_part, scope_ok, with_db, OrgQuery};
use crate::{
    auth::{DatabaseBusy, Forbidden, Unauthorized, SESSION_COOKIE},
    database::{ChatImageAccess, ChatImageScope, Database, Group, User},
};
use futures::TryStreamExt;
use serde::Deserialize;
use serde_json::json;
use warp::{
    http::{header, HeaderValue, StatusCode},
    hyper::Body,
    multipart::FormData,
    reply::Response,
    Filter, Rejection, Reply,
};

#[derive(Deserialize)]
struct Query {
    org: Option<i64>,
    group: Option<i64>,
    dm: Option<i64>,
}

#[derive(PartialEq, Eq)]
struct UploadGrant {
    org: i64,
    uploader: i64,
    scope: ChatImageScope,
    group_scope: Option<String>,
}

fn denied() -> Rejection {
    warp::reject::custom(Forbidden)
}

fn busy(error: anyhow::Error) -> Rejection {
    warp::reject::custom(DatabaseBusy(error))
}

async fn actor(db: &Database, cookie: Option<&str>) -> Result<User, Rejection> {
    let token = cookie.ok_or_else(|| warp::reject::custom(Unauthorized))?;
    db.fresh_session_user(token, now_secs())
        .await
        .map_err(busy)?
        .ok_or_else(|| warp::reject::custom(Unauthorized))
}

// Use fresh membership, not a 30-second cached answer. The caller holds the
// existing access gate while checking scope and performing protected I/O.
async fn group(db: &Database, user: &User, id: i64) -> Result<Group, Rejection> {
    let group = db.get_group(id).await.map_err(busy)?.ok_or_else(denied)?;
    if user.role == "root" {
        return Ok(group);
    }
    if user.org_id != Some(group.org_id) {
        return Err(denied());
    }
    if user.role == "admin" {
        return Ok(group);
    }
    let member = if group.scope == "group" {
        sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS(SELECT 1 FROM group_member WHERE group_id=? AND user_id=?)",
        )
        .bind(id)
        .bind(user.id)
        .fetch_one(db.read_only())
        .await
        .map_err(|e| busy(e.into()))?
    } else {
        false
    };
    if scope_ok(&group.scope, group.created_by, user.id, member) {
        Ok(group)
    } else {
        Err(denied())
    }
}

async fn current_participant(db: &Database, org: i64, user: i64) -> Result<bool, Rejection> {
    let participant =
        sqlx::query_as::<_, (String, Option<i64>)>("SELECT role,org_id FROM users WHERE id=?")
            .bind(user)
            .fetch_optional(db.read_only())
            .await
            .map_err(|e| busy(e.into()))?;
    Ok(participant.is_some_and(|(role, assigned)| role == "root" || assigned == Some(org)))
}

async fn upload_grant(
    db: &Database,
    cookie: Option<&str>,
    q: &Query,
) -> Result<UploadGrant, Rejection> {
    let user = actor(db, cookie).await?;
    match (q.group, q.dm) {
        (Some(id), None) => {
            let room = group(db, &user, id).await?;
            // A root account can act in another tenant, but the actual room,
            // not the caller's query, determines where its bytes are stored.
            if q.org.is_some_and(|org| org != room.org_id) {
                return Err(denied());
            }
            Ok(UploadGrant {
                org: room.org_id,
                uploader: user.id,
                scope: ChatImageScope {
                    group_id: Some(room.id),
                    dm_with: None,
                },
                group_scope: Some(room.scope),
            })
        }
        (None, target) => {
            let org = acting_org(&user, &OrgQuery { org: q.org }).ok_or_else(denied)?;
            if q.org.is_some_and(|requested| requested != org)
                || db.get_org(org).await.map_err(busy)?.is_none()
            {
                return Err(denied());
            }
            if let Some(peer) = target {
                // Match the existing DM send contract: its target belongs to
                // this organization, not a caller-selected foreign account.
                if db.user_org(peer).await.map_err(busy)? != Some(org) {
                    return Err(denied());
                }
            }
            Ok(UploadGrant {
                org,
                uploader: user.id,
                scope: ChatImageScope {
                    group_id: None,
                    dm_with: target,
                },
                group_scope: None,
            })
        }
        _ => Err(denied()),
    }
}

fn private(mut response: Response) -> Response {
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

// MIME is not authority. Normalize only known inert raster/media container
// types with matching leading bytes; otherwise serve a forced download. This
// is a conservative container check, not a promise that every codec decodes.
fn inline_media(declared: Option<&str>, data: &[u8]) -> Option<&'static str> {
    let kind = declared?.split(';').next()?.trim().to_ascii_lowercase();
    let riff = |form: &[u8]| data.starts_with(b"RIFF") && data.get(8..12) == Some(form);
    let iso = data.get(4..8) == Some(&b"ftyp"[..]);
    let ogg = data.starts_with(b"OggS");
    let webm = data.starts_with(&[0x1a, 0x45, 0xdf, 0xa3]);
    match kind.as_str() {
        "image/png" if data.starts_with(b"\x89PNG\r\n\x1a\n") => Some("image/png"),
        "image/jpeg" if data.starts_with(&[0xff, 0xd8, 0xff]) => Some("image/jpeg"),
        "image/gif" if data.starts_with(b"GIF87a") || data.starts_with(b"GIF89a") => {
            Some("image/gif")
        }
        "image/webp" if riff(b"WEBP") => Some("image/webp"),
        "image/bmp" if data.starts_with(b"BM") => Some("image/bmp"),
        "image/avif"
            if iso
                && (data.get(8..12) == Some(&b"avif"[..])
                    || data.get(8..12) == Some(&b"avis"[..])) =>
        {
            Some("image/avif")
        }
        "audio/webm" if webm => Some("audio/webm"),
        "video/webm" if webm => Some("video/webm"),
        "audio/ogg" if ogg => Some("audio/ogg"),
        "video/ogg" if ogg => Some("video/ogg"),
        "audio/mp4" if iso => Some("audio/mp4"),
        "video/mp4" if iso => Some("video/mp4"),
        "video/quicktime" if iso => Some("video/quicktime"),
        "audio/wav" | "audio/x-wav" if riff(b"WAVE") => Some("audio/wav"),
        "audio/flac" if data.starts_with(b"fLaC") => Some("audio/flac"),
        "audio/mpeg"
            if data.starts_with(b"ID3")
                || (data.len() >= 3 && data[0] == 0xff && data[1] & 0xe0 == 0xe0) =>
        {
            Some("audio/mpeg")
        }
        "audio/aac" if data.len() >= 3 && data[0] == 0xff && data[1] & 0xf6 == 0xf0 => {
            Some("audio/aac")
        }
        _ => None,
    }
}

async fn commit_upload(
    db: &Database,
    cookie: Option<&str>,
    q: &Query,
    before: UploadGrant,
    mime: Option<&str>,
    bytes: &[u8],
) -> Result<i64, Rejection> {
    // Multipart is drained without holding access_gate. Reacquire it and
    // revalidate the exact live session and room grant before storing bytes.
    let _gate = crate::access_gate().read().await;
    let grant = upload_grant(db, cookie, q).await?;
    if grant != before {
        return Err(denied());
    }
    let mime = inline_media(mime, bytes).unwrap_or("application/octet-stream");
    db.create_chat_image(
        grant.org,
        grant.uploader,
        grant.scope,
        Some(mime),
        bytes,
        now_secs(),
    )
    .await
    .map_err(busy)
}

async fn upload(
    cookie: Option<String>,
    db: Database,
    q: Query,
    form: FormData,
) -> Result<Response, Rejection> {
    if q.group.is_some() && q.dm.is_some() {
        return Ok(private(err(
            StatusCode::BAD_REQUEST,
            "pick one conversation",
        )));
    }
    // Reject unauthorized bodies before buffering multipart data, but don't
    // treat this first authorization as sufficient after streaming ends.
    let before = {
        let _gate = crate::access_gate().read().await;
        upload_grant(&db, cookie.as_deref(), &q).await?
    };
    receive_upload(cookie, db, q, before, form).await
}

async fn receive_upload(
    cookie: Option<String>,
    db: Database,
    q: Query,
    before: UploadGrant,
    mut form: FormData,
) -> Result<Response, Rejection> {
    let mut found = None;
    loop {
        match form.try_next().await {
            Ok(Some(part)) if part.name() == "file" => {
                let mime = part.content_type().map(str::to_owned);
                let bytes = match read_part(part).await {
                    Ok(bytes) => bytes,
                    Err(_) => {
                        return Ok(private(err(
                            StatusCode::BAD_REQUEST,
                            "could not read attachment",
                        )))
                    }
                };
                found = Some((mime, bytes));
                break;
            }
            Ok(Some(_)) => {}
            Ok(None) => break,
            Err(_) => return Ok(private(err(StatusCode::BAD_REQUEST, "invalid upload"))),
        }
    }
    let Some((mime, bytes)) = found else {
        return Ok(private(err(StatusCode::BAD_REQUEST, "no file field")));
    };
    let id = commit_upload(&db, cookie.as_deref(), &q, before, mime.as_deref(), &bytes).await?;
    Ok(private(
        warp::reply::json(&json!({"id":id,"url":format!("/api/chat-image/{id}")})).into_response(),
    ))
}

async fn may_read(db: &Database, user: &User, entry: &ChatImageAccess) -> Result<bool, Rejection> {
    if user.role != "root" && user.org_id != Some(entry.org_id) {
        return Ok(false);
    }
    match (entry.group_id, entry.dm_with, entry.uploaded_by) {
        // Being the uploader is not a bypass of current room membership.
        (Some(room), None, _) => Ok(group(db, user, room).await?.org_id == entry.org_id),
        (None, Some(peer), Some(sender)) if user.id == peer || user.id == sender => {
            // Both participants must still be valid for the recorded org.
            Ok(current_participant(db, entry.org_id, sender).await?
                && current_participant(db, entry.org_id, peer).await?)
        }
        (None, None, Some(sender)) => Ok(sender == user.id),
        // A legacy/orphaned row with unknown provenance cannot be attributed
        // to a conversation. Recover it via owner export, not by broadening
        // read authority to everyone in the organization.
        _ => Ok(false),
    }
}

async fn get(id: i64, cookie: Option<String>, db: Database) -> Result<Response, Rejection> {
    let _gate = crate::access_gate().read().await;
    let user = actor(&db, cookie.as_deref()).await?;
    let Some(entry) = db.chat_image_access(id).await.map_err(busy)? else {
        return Ok(private(err(StatusCode::NOT_FOUND, "no such attachment")));
    };
    if !may_read(&db, &user, &entry).await? {
        return Err(denied());
    }
    // Open content only after the current conversation and actor were checked.
    let Some(image) = db.get_chat_image(id).await.map_err(busy)? else {
        return Ok(private(err(StatusCode::NOT_FOUND, "no such attachment")));
    };
    let mime = inline_media(image.mime.as_deref(), &image.data);
    let response = warp::http::Response::builder()
        .header(
            header::CONTENT_TYPE,
            mime.unwrap_or("application/octet-stream"),
        )
        .header(
            header::CONTENT_DISPOSITION,
            if mime.is_some() {
                "inline"
            } else {
                "attachment"
            },
        )
        .header("x-content-type-options", "nosniff")
        .header("content-security-policy", "default-src 'none'; sandbox")
        .header("cross-origin-resource-policy", "same-origin")
        .header("referrer-policy", "no-referrer")
        .body(Body::from(image.data))
        .expect("fixed attachment response headers");
    Ok(private(response))
}

pub(super) fn routes(
    db: Database,
) -> impl Filter<Extract = (Response,), Error = Rejection> + Clone {
    let post = warp::path!("chat-image")
        .and(warp::post())
        .and(warp::cookie::optional(SESSION_COOKIE))
        .and(with_db(db.clone()))
        .and(warp::query::<Query>())
        .and(warp::multipart::form().max_length(16 * 1024 * 1024))
        .and_then(upload);
    let get = warp::path!("chat-image" / i64)
        .and(warp::get())
        .and(warp::cookie::optional(SESSION_COOKIE))
        .and(with_db(db))
        .and_then(get);
    post.or(get).unify().boxed()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::sync::Notify;
    use warp::http::Response as HttpResponse;

    type TestResponse = HttpResponse<bytes::Bytes>;

    async fn fixture() -> (tempfile::NamedTempFile, Database, i64, i64, i64, i64, i64) {
        let tmp = tempfile::NamedTempFile::new().unwrap();
        let db = Database::new(&format!("sqlite://{}", tmp.path().display()))
            .await
            .unwrap();
        db.create_user_if_absent("owner", "Owner", "hash", "root", None)
            .await
            .unwrap();
        let owner = db.get_user_by_email("owner").await.unwrap().unwrap();
        db.create_session("fixture-owner", owner.id, now_secs() + 3600)
            .await
            .unwrap();
        let org = db.create_org("First", "first", 1).await.unwrap();
        let elsewhere = db.create_org("Second", "second", 1).await.unwrap();
        for name in ["alice", "bob", "carol"] {
            db.create_user_if_absent(name, name, "hash", "user", Some(org.id))
                .await
                .unwrap();
            let account = db.get_user_by_email(name).await.unwrap().unwrap();
            db.create_session(&format!("fixture-{name}"), account.id, now_secs() + 3600)
                .await
                .unwrap();
        }
        let alice = db.get_user_by_email("alice").await.unwrap().unwrap().id;
        let bob = db.get_user_by_email("bob").await.unwrap().unwrap().id;
        let group = db
            .create_group(org.id, "Team", owner.id, 1, "group")
            .await
            .unwrap();
        db.add_group_member(group.id, alice, "member")
            .await
            .unwrap();
        db.add_group_member(group.id, bob, "member").await.unwrap();
        (tmp, db, org.id, elsewhere.id, group.id, alice, bob)
    }

    fn body(mime: &str, content: &[u8]) -> Vec<u8> {
        let mut data = format!(
            "--fixture-boundary\r\nContent-Disposition: form-data; name=\"file\"; filename=\"fixture.bin\"\r\nContent-Type: {mime}\r\n\r\n"
        ).into_bytes();
        data.extend_from_slice(content);
        data.extend_from_slice(b"\r\n--fixture-boundary--\r\n");
        data
    }

    async fn post(
        db: &Database,
        token: &str,
        query: &str,
        mime: &str,
        content: &[u8],
    ) -> TestResponse {
        let api = super::super::routes(db.clone(), Default::default(), Default::default(), None)
            .recover(crate::auth::handle_rejection);
        let data = body(mime, content);
        warp::test::request()
            .method("POST")
            .path(&format!("/chat-image?{query}"))
            .header("cookie", format!("authpad_session={token}"))
            .header(
                "content-type",
                "multipart/form-data; boundary=fixture-boundary",
            )
            .header("content-length", data.len().to_string())
            .body(data)
            .reply(&api)
            .await
    }

    async fn read(db: &Database, token: &str, id: i64) -> TestResponse {
        let api = super::super::routes(db.clone(), Default::default(), Default::default(), None)
            .recover(crate::auth::handle_rejection);
        warp::test::request()
            .method("GET")
            .path(&format!("/chat-image/{id}"))
            .header("cookie", format!("authpad_session={token}"))
            .reply(&api)
            .await
    }

    fn id(response: &TestResponse) -> i64 {
        assert_eq!(response.status(), StatusCode::OK);
        serde_json::from_slice::<serde_json::Value>(response.body()).unwrap()["id"]
            .as_i64()
            .unwrap()
    }

    #[tokio::test]
    async fn attachments_follow_current_conversation_and_tenant_authorization() {
        let (_tmp, db, org, elsewhere, room, alice, bob) = fixture().await;
        let mismatch = post(
            &db,
            "fixture-owner",
            &format!("org={elsewhere}&group={room}"),
            "image/png",
            b"fixture",
        )
        .await;
        assert_eq!(mismatch.status(), StatusCode::FORBIDDEN);
        let root_post = post(
            &db,
            "fixture-owner",
            &format!("group={room}"),
            "image/png",
            b"fixture",
        )
        .await;
        assert_eq!(
            db.chat_image_access(id(&root_post))
                .await
                .unwrap()
                .unwrap()
                .org_id,
            org
        );

        let uploaded = post(
            &db,
            "fixture-alice",
            &format!("group={room}&org={org}"),
            "image/png",
            b"fixture",
        )
        .await;
        let group_image = id(&uploaded);
        assert_eq!(
            read(&db, "fixture-alice", group_image).await.status(),
            StatusCode::OK
        );
        assert_eq!(
            read(&db, "fixture-bob", group_image).await.status(),
            StatusCode::OK
        );
        assert_eq!(
            read(&db, "fixture-carol", group_image).await.status(),
            StatusCode::FORBIDDEN
        );
        // Revoking even the original uploader removes that room's read access.
        db.remove_group_member(room, alice).await.unwrap();
        assert_eq!(
            read(&db, "fixture-alice", group_image).await.status(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            read(&db, "fixture-bob", group_image).await.status(),
            StatusCode::OK
        );
        let dm = id(&post(
            &db,
            "fixture-alice",
            &format!("dm={bob}&org={org}"),
            "image/png",
            b"fixture",
        )
        .await);
        assert_eq!(
            read(&db, "fixture-alice", dm).await.status(),
            StatusCode::OK
        );
        assert_eq!(read(&db, "fixture-bob", dm).await.status(), StatusCode::OK);
        assert_eq!(
            read(&db, "fixture-owner", dm).await.status(),
            StatusCode::FORBIDDEN
        );
        db.admin_update_user(bob, None, None, None, Some(Some(elsewhere)), None)
            .await
            .unwrap();
        assert_eq!(
            read(&db, "fixture-alice", dm).await.status(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            read(&db, "fixture-bob", dm).await.status(),
            StatusCode::UNAUTHORIZED
        );

        let draft = id(&post(
            &db,
            "fixture-alice",
            &format!("org={org}"),
            "image/png",
            b"fixture",
        )
        .await);
        assert_eq!(
            read(&db, "fixture-alice", draft).await.status(),
            StatusCode::OK
        );
        assert_eq!(
            read(&db, "fixture-carol", draft).await.status(),
            StatusCode::FORBIDDEN
        );
        let unknown: i64 = sqlx::query_scalar(
            "INSERT INTO chat_image(org_id,mime,data,created_at) VALUES (?,?,?,?) RETURNING id",
        )
        .bind(org)
        .bind("application/octet-stream")
        .bind(b"fixture".as_slice())
        .bind(1)
        .fetch_one(db.write())
        .await
        .unwrap();
        assert_eq!(
            read(&db, "fixture-carol", unknown).await.status(),
            StatusCode::FORBIDDEN
        );
    }

    #[tokio::test]
    async fn attachment_replies_have_safe_disposition_and_private_cache_policy() {
        let (_tmp, db, _, _, room, _, _) = fixture().await;
        let query = format!("group={room}");
        for (declared, bytes, expected, disposition) in [
            (
                "image/png",
                b"\x89PNG\r\n\x1a\nfixture".as_slice(),
                "image/png",
                "inline",
            ),
            (
                "audio/webm;codecs=opus",
                b"\x1a\x45\xdf\xa3fixture".as_slice(),
                "audio/webm",
                "inline",
            ),
            (
                "audio/mp4",
                b"\0\0\0\x18ftypM4A fixture".as_slice(),
                "audio/mp4",
                "inline",
            ),
            (
                "image/svg+xml",
                b"fixture".as_slice(),
                "application/octet-stream",
                "attachment",
            ),
            (
                "text/html",
                b"fixture".as_slice(),
                "application/octet-stream",
                "attachment",
            ),
            (
                "image/png",
                b"fixture".as_slice(),
                "application/octet-stream",
                "attachment",
            ),
            (
                "application/octet-stream",
                b"fixture".as_slice(),
                "application/octet-stream",
                "attachment",
            ),
        ] {
            let uploaded = post(&db, "fixture-alice", &query, declared, bytes).await;
            let response = read(&db, "fixture-bob", id(&uploaded)).await;
            assert_eq!(response.status(), StatusCode::OK);
            assert_eq!(response.body().as_ref(), bytes);
            assert_eq!(response.headers()[header::CONTENT_TYPE], expected);
            assert_eq!(response.headers()[header::CONTENT_DISPOSITION], disposition);
            assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
            assert_eq!(response.headers()["x-content-type-options"], "nosniff");
            assert!(response.headers()["content-security-policy"]
                .to_str()
                .unwrap()
                .contains("sandbox"));
            assert_eq!(
                response.headers()["cross-origin-resource-policy"],
                "same-origin"
            );
        }
    }

    #[tokio::test]
    async fn outer_server_preserves_attachment_policy_and_defaults_to_application_policy() {
        let (_tmp, db, _, _, room, _, _) = fixture().await;
        let uploaded = post(
            &db,
            "fixture-alice",
            &format!("group={room}"),
            "text/html",
            b"fixture",
        )
        .await;
        let app = crate::server(crate::ServerConfig {
            database: Some(db),
            ..Default::default()
        });
        let attachment = warp::test::request()
            .path(&format!("/api/chat-image/{}", id(&uploaded)))
            .header("cookie", "authpad_session=fixture-bob")
            .reply(&app)
            .await;
        assert_eq!(attachment.status(), StatusCode::OK);
        assert_eq!(
            attachment.headers()["content-security-policy"],
            "default-src 'none'; sandbox"
        );
        assert_eq!(
            attachment.headers()["content-type"],
            "application/octet-stream"
        );
        assert_eq!(attachment.headers()["cache-control"], "no-store");
        let ordinary = warp::test::request()
            .path("/api/me")
            .header("cookie", "authpad_session=fixture-bob")
            .reply(&app)
            .await;
        assert_eq!(ordinary.status(), StatusCode::OK);
        let policy = ordinary
            .headers()
            .get("content-security-policy")
            .or_else(|| {
                ordinary
                    .headers()
                    .get("content-security-policy-report-only")
            })
            .unwrap()
            .to_str()
            .unwrap();
        assert!(policy.contains("default-src 'self'"));
        assert!(policy.contains("frame-ancestors 'none'"));
    }

    #[tokio::test]
    async fn admitted_stream_waits_without_holding_access_gate_and_revalidates_on_commit() {
        let (_tmp, db, _, _, room, alice, _) = fixture().await;
        let admitted = Arc::new(Notify::new());
        let notify = admitted.clone();
        // Same admission/read/commit functions as the actual route, with a
        // deterministic fixture notification after authorization and before
        // reading the rest of the multipart stream.
        let filter = warp::path!("chat-image")
            .and(warp::post())
            .and(warp::cookie::optional::<String>(SESSION_COOKIE))
            .and(with_db(db.clone()))
            .and(warp::query::<Query>())
            .and(warp::multipart::form().max_length(16 * 1024 * 1024))
            .and_then(
                move |cookie: Option<String>, db: Database, q: Query, form: FormData| {
                    let notify = notify.clone();
                    async move {
                        let before = {
                            let _gate = crate::access_gate().read().await;
                            upload_grant(&db, cookie.as_deref(), &q).await?
                        };
                        notify.notify_one();
                        receive_upload(cookie, db, q, before, form).await
                    }
                },
            )
            .recover(crate::auth::handle_rejection);
        let (address, server) = warp::serve(filter).bind_ephemeral(([127, 0, 0, 1], 0));
        let server = tokio::spawn(server);
        let mut socket = tokio::net::TcpStream::connect(address).await.unwrap();
        let data = body("image/png", b"fixture");
        // Stop inside the file, before any closing multipart delimiter.
        let split = data.windows(4).position(|w| w == b"\r\n\r\n").unwrap() + 6;
        socket.write_all(format!(
            "POST /chat-image?group={room} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nCookie: authpad_session=fixture-alice\r\nContent-Type: multipart/form-data; boundary=fixture-boundary\r\nContent-Length: {}\r\n\r\n",
            data.len()
        ).as_bytes()).await.unwrap();
        socket.write_all(&data[..split]).await.unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(5), admitted.notified())
            .await
            .unwrap();
        // Membership update can complete while the upload awaits its last
        // bytes. The post-drain write path must observe the new grant state.
        {
            let _gate = crate::access_gate().write().await;
            db.remove_group_member(room, alice).await.unwrap();
        }
        socket.write_all(&data[split..]).await.unwrap();
        let mut response = Vec::new();
        tokio::time::timeout(
            std::time::Duration::from_secs(5),
            socket.read_to_end(&mut response),
        )
        .await
        .unwrap()
        .unwrap();
        assert!(
            String::from_utf8_lossy(&response).starts_with("HTTP/1.1 403"),
            "{:?}",
            response
        );
        assert_eq!(db.table_rows("chat_image").await.unwrap(), 0);
        server.abort();
    }

    #[tokio::test]
    async fn in_flight_upload_rechecks_the_session_even_when_room_membership_is_unchanged() {
        let (_tmp, db, _, _, room, _, _) = fixture().await;
        let q = Query {
            org: None,
            group: Some(room),
            dm: None,
        };
        let before = upload_grant(&db, Some("fixture-alice"), &q).await.unwrap();
        // A caller's already-resolved identity is not sufficient authorization.
        db.delete_session("fixture-alice").await.unwrap();
        let result = commit_upload(
            &db,
            Some("fixture-alice"),
            &q,
            before,
            Some("image/png"),
            b"fixture",
        )
        .await;
        assert!(result.unwrap_err().find::<Unauthorized>().is_some());
        assert_eq!(db.table_rows("chat_image").await.unwrap(), 0);
    }
}
