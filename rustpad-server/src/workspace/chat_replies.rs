//! Explicit same-conversation replies. Original plain-send routes are
//! unchanged; only an explicitly supplied parent creates a relationship.

use super::{dm_ctx, epk_header, err, now_secs, polls, with_db, DmQuery};
use crate::{
    auth::{DatabaseBusy, Forbidden, SESSION_COOKIE},
    crypto,
    database::{valid_reply_body, valid_reply_rows, Database},
};
use serde::Deserialize;
use serde_json::{json, Map, Value};
use warp::{http::StatusCode, reply::Response, Filter, Rejection};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ReplyBody {
    parent_id: i64,
    body: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DmReplyBody {
    parent_id: i64,
    body: String,
    org: Option<i64>,
}

fn invalid_reply() -> Response {
    polls::no_store(err(
        StatusCode::BAD_REQUEST,
        "reply needs a positive parent ID and a non-empty message up to 8000 bytes",
    ))
}

fn missing_parent() -> Response {
    polls::no_store(err(
        StatusCode::NOT_FOUND,
        "reply parent not found in this conversation",
    ))
}

fn body<T: serde::de::DeserializeOwned>(epk: &Option<String>, raw: &[u8]) -> Option<T> {
    crypto::open_request(epk, raw).and_then(|data| serde_json::from_slice(&data).ok())
}

async fn group_reply(
    group_id: i64,
    session: Option<String>,
    db: Database,
    epk: Option<String>,
    raw: bytes::Bytes,
) -> Result<Response, Rejection> {
    let _gate = crate::access_gate().read().await;
    let user = polls::actor(&db, session).await?;
    let group = polls::group_for_actor(&db, &user, group_id).await?;
    let Some(reply) = body::<ReplyBody>(&epk, &raw) else {
        return Ok(invalid_reply());
    };
    let text = reply.body.trim();
    if !valid_reply_body(text, reply.parent_id) {
        return Ok(invalid_reply());
    }
    let result = db
        .create_group_reply(
            group.id,
            group.org_id,
            user.id,
            reply.parent_id,
            text,
            now_secs(),
        )
        .await
        .map_err(|e| warp::reject::custom(DatabaseBusy(e)))?;
    let Some(id) = result else {
        return Ok(missing_parent());
    };
    Ok(polls::no_store(crypto::seal_reply(
        &epk,
        &json!({"message_id":id,"reply_to":reply.parent_id}),
    )))
}

async fn dm_reply(
    peer: i64,
    session: Option<String>,
    db: Database,
    epk: Option<String>,
    raw: bytes::Bytes,
) -> Result<Response, Rejection> {
    let _gate = crate::access_gate().read().await;
    let user = polls::actor(&db, session).await?;
    let Some(reply) = body::<DmReplyBody>(&epk, &raw) else {
        return Ok(invalid_reply());
    };
    if peer == user.id || (user.role != "root" && reply.org.is_some() && reply.org != user.org_id) {
        return Err(warp::reject::custom(Forbidden));
    }
    let org_id = dm_ctx(
        &db,
        &user,
        &DmQuery {
            with: peer,
            org: reply.org,
        },
    )
    .await?;
    let text = reply.body.trim();
    if !valid_reply_body(text, reply.parent_id) {
        return Ok(invalid_reply());
    }
    let result = db
        .create_dm_reply(org_id, user.id, peer, reply.parent_id, text, now_secs())
        .await
        .map_err(|e| warp::reject::custom(DatabaseBusy(e)))?;
    let Some(id) = result else {
        return Ok(missing_parent());
    };
    Ok(polls::no_store(crypto::seal_reply(
        &epk,
        &json!({"message_id":id,"reply_to":reply.parent_id}),
    )))
}

pub(super) fn routes(
    db: Database,
) -> impl Filter<Extract = (Response,), Error = Rejection> + Clone {
    let groups = warp::path!("chat-replies" / "groups" / i64)
        .and(warp::post())
        .and(warp::header::exact("x-cortex-reply-action", "1"))
        .and(warp::cookie::optional::<String>(SESSION_COOKIE))
        .and(with_db(db.clone()))
        .and(epk_header())
        .and(warp::body::content_length_limit(32 * 1024))
        .and(warp::body::bytes())
        .and_then(group_reply);
    let dms = warp::path!("chat-replies" / "dms" / i64)
        .and(warp::post())
        .and(warp::header::exact("x-cortex-reply-action", "1"))
        .and(warp::cookie::optional::<String>(SESSION_COOKIE))
        .and(with_db(db))
        .and(epk_header())
        .and(warp::body::content_length_limit(32 * 1024))
        .and(warp::body::bytes())
        .and_then(dm_reply);
    groups.or(dms).unify().boxed()
}

const REPLY_TABLES: [&str; 2] = ["group_message_reply", "dm_message_reply"];

/// Preserve compatibility for archives with no links. A v3 archive cannot
/// be silently imported by an older release that omits the relationships.
pub(super) fn archive_version(tables: &Map<String, Value>) -> i64 {
    if REPLY_TABLES.iter().any(|name| {
        tables
            .get(*name)
            .and_then(Value::as_array)
            .is_some_and(|rows| !rows.is_empty())
    }) {
        3
    } else {
        polls::archive_version(tables)
    }
}

pub(super) fn valid_archive_tables(manifest: &Value) -> bool {
    let Some(version @ (1 | 2 | 3 | 4)) = manifest["cortex_export"].as_i64() else {
        return false;
    };
    if !polls::valid_archive_tables(manifest) || !manifest["tables"].is_object() {
        return false;
    }
    REPLY_TABLES
        .iter()
        .all(|name| match manifest["tables"].get(*name) {
            Some(value) => value.as_array().is_some_and(|rows| {
                if version >= 3 {
                    valid_reply_rows(rows)
                } else {
                    rows.is_empty()
                }
            }),
            None => version < 3,
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fixture {
        _file: tempfile::NamedTempFile,
        db: Database,
        org: i64,
        foreign_org: i64,
        owner: i64,
        author: i64,
        viewer: i64,
        outsider: i64,
        foreign: i64,
        group: i64,
        other: i64,
        foreign_group: i64,
    }

    async fn fixture() -> Fixture {
        let file = tempfile::NamedTempFile::new().unwrap();
        let db = Database::new(&format!("sqlite://{}", file.path().display()))
            .await
            .unwrap();
        let org = db.create_org("Team", "team", 1).await.unwrap().id;
        let foreign_org = db.create_org("Other", "other", 1).await.unwrap().id;
        let mut ids = Vec::new();
        for (name, role, org_id) in [
            ("owner", "root", None),
            ("author", "user", Some(org)),
            ("viewer", "user", Some(org)),
            ("outsider", "user", Some(org)),
            ("foreign", "user", Some(foreign_org)),
        ] {
            db.create_user_if_absent(name, name, "fixture", role, org_id)
                .await
                .unwrap();
            let id = db.get_user_by_email(name).await.unwrap().unwrap().id;
            db.create_session(&format!("reply-{name}"), id, now_secs() + 3600)
                .await
                .unwrap();
            ids.push(id);
        }
        let group = db
            .create_group(org, "Visible", ids[1], 1, "group")
            .await
            .unwrap()
            .id;
        db.add_group_member(group, ids[2], "member").await.unwrap();
        let other = db
            .create_group(org, "Other", ids[3], 1, "group")
            .await
            .unwrap()
            .id;
        let foreign_group = db
            .create_group(foreign_org, "Foreign", ids[4], 1, "group")
            .await
            .unwrap()
            .id;
        Fixture {
            _file: file,
            db,
            org,
            foreign_org,
            owner: ids[0],
            author: ids[1],
            viewer: ids[2],
            outsider: ids[3],
            foreign: ids[4],
            group,
            other,
            foreign_group,
        }
    }

    async fn post(
        db: &Database,
        path: &str,
        user: &str,
        payload: Value,
    ) -> warp::http::Response<bytes::Bytes> {
        let api = super::super::routes(db.clone(), Default::default(), Default::default(), None)
            .recover(crate::auth::handle_rejection);
        warp::test::request()
            .method("POST")
            .path(path)
            .header("cookie", format!("authpad_session=reply-{user}"))
            .header("x-cortex-reply-action", "1")
            .json(&payload)
            .reply(&api)
            .await
    }

    async fn get(db: &Database, path: &str, user: &str) -> Value {
        let api = super::super::routes(db.clone(), Default::default(), Default::default(), None)
            .recover(crate::auth::handle_rejection);
        let res = warp::test::request()
            .method("GET")
            .path(path)
            .header("cookie", format!("authpad_session=reply-{user}"))
            .reply(&api)
            .await;
        assert_eq!(res.status(), StatusCode::OK, "{path}");
        serde_json::from_slice(res.body()).unwrap()
    }

    async fn create_message(db: &Database, group: i64, actor: i64, text: &str) -> i64 {
        db.create_message(group, actor, text, 1).await.unwrap();
        sqlx::query_scalar("SELECT MAX(id) FROM message")
            .fetch_one(db.read_only())
            .await
            .unwrap()
    }

    async fn create_dm(db: &Database, org: i64, actor: i64, peer: i64, text: &str) -> i64 {
        db.create_dm(org, actor, peer, text, 1).await.unwrap();
        sqlx::query_scalar("SELECT MAX(id) FROM dm")
            .fetch_one(db.read_only())
            .await
            .unwrap()
    }

    fn message(page: &Value, id: i64) -> &Value {
        page["messages"]
            .as_array()
            .unwrap()
            .iter()
            .find(|m| m["id"] == id)
            .unwrap()
    }

    #[tokio::test]
    async fn group_reply_creates_one_child_and_rejects_foreign_or_deleted_sources() {
        let f = fixture().await;
        let parent = create_message(&f.db, f.group, f.author, "private parent text").await;
        let other = create_message(&f.db, f.other, f.outsider, "other source").await;
        let foreign = create_message(&f.db, f.foreign_group, f.foreign, "foreign source").await;
        let path = format!("/chat-replies/groups/{}", f.group);
        for id in [other, foreign, 999999] {
            let response = post(
                &f.db,
                &path,
                "viewer",
                json!({"parent_id":id,"body":"invalid child"}),
            )
            .await;
            assert_eq!(response.status(), StatusCode::NOT_FOUND);
            assert_eq!(response.headers()["cache-control"], "no-store");
            assert!(!String::from_utf8_lossy(response.body()).contains("source"));
        }
        for user in ["outsider", "foreign", "missing"] {
            let response = post(
                &f.db,
                &path,
                user,
                json!({"parent_id":parent,"body":"blocked child"}),
            )
            .await;
            assert!(matches!(
                response.status(),
                StatusCode::FORBIDDEN | StatusCode::UNAUTHORIZED
            ));
        }
        for invalid in [
            json!({"parent_id":0,"body":"x"}),
            json!({"parent_id":parent,"body":" "}),
            json!({"parent_id":parent,"body":"x".repeat(8001)}),
            json!({"parent_id":parent,"body":"x","author":"spoof"}),
        ] {
            assert_eq!(
                post(&f.db, &path, "viewer", invalid).await.status(),
                StatusCode::BAD_REQUEST
            );
        }
        assert_eq!(f.db.table_rows("message").await.unwrap(), 3);
        assert_eq!(f.db.table_rows("group_message_reply").await.unwrap(), 0);

        let res = post(
            &f.db,
            &path,
            "viewer",
            json!({"parent_id":parent,"body":" answer "}),
        )
        .await;
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(res.headers()["cache-control"], "no-store");
        assert!(!String::from_utf8_lossy(res.body()).contains("private parent text"));
        let response: Value = serde_json::from_slice(res.body()).unwrap();
        let child = response["message_id"].as_i64().unwrap();
        assert_eq!(response, json!({"message_id":child,"reply_to":parent}));
        assert_eq!(f.db.table_rows("message").await.unwrap(), 4);
        for p in [
            format!("/chat?group_id={}", f.group),
            format!("/chat-history/groups/{}", f.group),
        ] {
            let page = get(&f.db, &p, "viewer").await;
            let m = message(&page, child);
            assert_eq!(m["body"], "answer");
            assert_eq!(m["reply_to"], parent);
            assert!(!m.to_string().contains("private parent text"));
            assert!(message(&page, parent).get("reply_to").is_none());
        }

        assert!(f
            .db
            .edit_message(child, f.viewer, "edited child", 2)
            .await
            .unwrap());
        assert_eq!(
            f.db.list_messages(f.group, 10)
                .await
                .unwrap()
                .last()
                .unwrap()
                .reply_to,
            Some(parent)
        );
        assert!(f.db.delete_message(parent, f.author, false).await.unwrap());
        assert_eq!(f.db.table_rows("group_message_reply").await.unwrap(), 0);
        let page = get(
            &f.db,
            &format!("/chat-history/groups/{}", f.group),
            "viewer",
        )
        .await;
        let m = message(&page, child);
        assert_eq!(m["body"], "edited child");
        assert!(m.get("reply_to").is_none());
        assert_eq!(
            post(
                &f.db,
                &path,
                "viewer",
                json!({"parent_id":parent,"body":"late"})
            )
            .await
            .status(),
            StatusCode::NOT_FOUND
        );

        assert!(f.db.is_group_member(f.group, f.viewer).await.unwrap());
        sqlx::query("DELETE FROM group_member WHERE group_id=?1 AND user_id=?2")
            .bind(f.group)
            .bind(f.viewer)
            .execute(f.db.write())
            .await
            .unwrap();
        assert_eq!(
            post(
                &f.db,
                &path,
                "viewer",
                json!({"parent_id":child,"body":"stale membership"})
            )
            .await
            .status(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(f.db.table_rows("message").await.unwrap(), 3);
    }

    #[tokio::test]
    async fn direct_reply_is_exact_pair_scoped_reversible_and_freshly_authorized() {
        let f = fixture().await;
        let parent = create_dm(&f.db, f.org, f.author, f.viewer, "direct parent").await;
        let other = create_dm(&f.db, f.org, f.author, f.outsider, "other private pair").await;
        let mismatch =
            create_dm(&f.db, f.foreign_org, f.author, f.viewer, "wrong tenant row").await;
        let path = format!("/chat-replies/dms/{}", f.author);
        for id in [other, mismatch, 999999] {
            assert_eq!(
                post(
                    &f.db,
                    &path,
                    "viewer",
                    json!({"parent_id":id,"body":"blocked"})
                )
                .await
                .status(),
                StatusCode::NOT_FOUND
            );
        }
        assert_eq!(
            post(
                &f.db,
                &path,
                "viewer",
                json!({"parent_id":parent,"body":"blocked","org":f.foreign_org})
            )
            .await
            .status(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            post(
                &f.db,
                &format!("/chat-replies/dms/{}", f.viewer),
                "viewer",
                json!({"parent_id":parent,"body":"self"})
            )
            .await
            .status(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            post(
                &f.db,
                &path,
                "foreign",
                json!({"parent_id":parent,"body":"blocked"})
            )
            .await
            .status(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            post(
                &f.db,
                &path,
                "owner",
                json!({"parent_id":parent,"body":"blocked"})
            )
            .await
            .status(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            post(
                &f.db,
                &path,
                "owner",
                json!({"parent_id":parent,"body":"blocked","org":f.org})
            )
            .await
            .status(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(f.db.table_rows("dm").await.unwrap(), 3);

        let res = post(
            &f.db,
            &path,
            "viewer",
            json!({"parent_id":parent,"body":"direct answer"}),
        )
        .await;
        assert_eq!(res.status(), StatusCode::OK);
        let response: Value = serde_json::from_slice(res.body()).unwrap();
        let child = response["message_id"].as_i64().unwrap();
        for p in [
            format!("/dm?with={}", f.author),
            format!("/chat-history/dms/{}", f.author),
        ] {
            let page = get(&f.db, &p, "viewer").await;
            let m = message(&page, child);
            assert_eq!(m["reply_to"], parent);
            assert_eq!(m["body"], "direct answer");
        }
        let root_parent = create_dm(&f.db, f.org, f.owner, f.author, "root participated").await;
        assert_eq!(
            post(
                &f.db,
                &path,
                "owner",
                json!({"parent_id":root_parent,"body":"own pair","org":f.org})
            )
            .await
            .status(),
            StatusCode::OK
        );
        assert!(f.db.delete_dm_message(parent, f.author).await.unwrap());
        let page = get(&f.db, &format!("/dm?with={}", f.author), "viewer").await;
        assert!(message(&page, child).get("reply_to").is_none());
        assert_eq!(
            post(
                &f.db,
                &path,
                "viewer",
                json!({"parent_id":child,"body":"next"})
            )
            .await
            .status(),
            StatusCode::OK
        );
        f.db.clear_dm(f.org, f.viewer, f.author).await.unwrap();
        assert_eq!(
            f.db.table_rows("dm_message_reply").await.unwrap(),
            1,
            "other pair remains"
        );
        assert!(f
            .db
            .get_session_user("reply-viewer", now_secs())
            .await
            .unwrap()
            .is_some());
        sqlx::query("DELETE FROM session WHERE token_digest=?")
            .bind(crate::auth::session_token_digest("reply-viewer"))
            .execute(f.db.write())
            .await
            .unwrap();
        assert_eq!(
            post(
                &f.db,
                &path,
                "viewer",
                json!({"parent_id":child,"body":"revoked"})
            )
            .await
            .status(),
            StatusCode::UNAUTHORIZED
        );
    }

    #[tokio::test]
    async fn reply_route_encrypts_and_rolls_back_if_link_write_fails() {
        use base64::{engine::general_purpose::STANDARD as B64, Engine};
        use p256::SecretKey;

        let f = fixture().await;
        let parent = create_message(&f.db, f.group, f.author, "source").await;
        let path = format!("/chat-replies/groups/{}", f.group);
        let body = json!({"parent_id":parent,"body":"synthetic reply"});
        let api = super::super::routes(f.db.clone(), Default::default(), Default::default(), None)
            .recover(crate::auth::handle_rejection);
        let no_header = warp::test::request()
            .method("POST")
            .path(&path)
            .header("cookie", "authpad_session=reply-viewer")
            .json(&body)
            .reply(&api)
            .await;
        assert!(!no_header.status().is_success());
        let oversized = warp::test::request()
            .method("POST")
            .path(&path)
            .header("cookie", "authpad_session=reply-viewer")
            .header("x-cortex-reply-action", "1")
            .json(&json!({"parent_id":parent,"body":"x".repeat(33000)}))
            .reply(&api)
            .await;
        assert!(!oversized.status().is_success());
        assert_eq!(f.db.table_rows("message").await.unwrap(), 1);

        sqlx::query("CREATE TRIGGER fixture_reply_fail BEFORE INSERT ON group_message_reply BEGIN SELECT RAISE(ABORT,'fixture failed'); END")
            .execute(f.db.write()).await.unwrap();
        assert!(!post(&f.db, &path, "viewer", body.clone())
            .await
            .status()
            .is_success());
        assert_eq!(f.db.table_rows("message").await.unwrap(), 1);
        assert_eq!(f.db.table_rows("group_message_reply").await.unwrap(), 0);
        sqlx::query("DROP TRIGGER fixture_reply_fail")
            .execute(f.db.write())
            .await
            .unwrap();

        let secret = SecretKey::random(&mut rand::thread_rng());
        let epk = B64.encode(secret.public_key().to_sec1_bytes());
        let envelope = crypto::keys()
            .seal(&epk, &serde_json::to_vec(&body).unwrap())
            .unwrap();
        let res = warp::test::request()
            .method("POST")
            .path(&path)
            .header("cookie", "authpad_session=reply-viewer")
            .header("x-cortex-reply-action", "1")
            .header("x-cortex-epk", &epk)
            .json(&envelope)
            .reply(&api)
            .await;
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(res.headers()["cache-control"], "no-store");
        let sealed: crypto::Envelope = serde_json::from_slice(res.body()).unwrap();
        let plaintext = crypto::keys().open(&epk, &sealed).unwrap();
        let result: Value = serde_json::from_slice(&plaintext).unwrap();
        assert_eq!(result["reply_to"], parent);
        assert_eq!(f.db.table_rows("message").await.unwrap(), 2);
        assert_eq!(f.db.table_rows("group_message_reply").await.unwrap(), 1);
    }

    #[test]
    fn reply_archive_versions_are_lossless_and_strict() {
        let legacy = json!({"cortex_export":1,"tables":{}});
        let v2 = json!({"cortex_export":2,"tables":{"group_poll_option":[],"group_poll_vote":[]}});
        let v3 = json!({"cortex_export":3,"tables":{"group_poll_option":[],"group_poll_vote":[],
            "group_message_reply":[{"message_id":2,"parent_id":1}],"dm_message_reply":[]}});
        assert!(valid_archive_tables(&legacy));
        assert!(valid_archive_tables(&v2));
        assert!(valid_archive_tables(&v3));
        assert_eq!(archive_version(legacy["tables"].as_object().unwrap()), 1);
        assert_eq!(archive_version(v3["tables"].as_object().unwrap()), 3);
        let polls_only = json!({"group_poll_option":[{}],"group_poll_vote":[],"group_message_reply":[],"dm_message_reply":[]});
        assert_eq!(archive_version(polls_only.as_object().unwrap()), 2);
        for version in [1, 2] {
            let mut lossy = v3.clone();
            lossy["cortex_export"] = json!(version);
            assert!(!valid_archive_tables(&lossy));
        }
        for name in [
            "group_poll_option",
            "group_poll_vote",
            "group_message_reply",
            "dm_message_reply",
        ] {
            let mut missing = v3.clone();
            missing["tables"].as_object_mut().unwrap().remove(name);
            assert!(!valid_archive_tables(&missing));
        }
        for bad in [
            json!({"message_id":2,"parent_id":2}),
            json!({"message_id":2,"parent_id":"1"}),
            json!({"message_id":2,"parent_id":true}),
            json!({"parent_id":1}),
            json!({"message_id":2,"parent_id":1,"body":"copied source"}),
        ] {
            let mut malformed = v3.clone();
            malformed["tables"]["group_message_reply"] = json!([bad]);
            assert!(!valid_archive_tables(&malformed));
        }
    }

    #[tokio::test]
    async fn reply_archive_round_trip_is_tenant_scoped_and_malformed_links_rollback() {
        let f = fixture().await;
        let other = create_message(&f.db, f.other, f.outsider, "wrong group parent").await;
        let gp = create_message(&f.db, f.group, f.author, "group parent").await;
        let gc =
            f.db.create_group_reply(f.group, f.org, f.viewer, gp, "group child", 2)
                .await
                .unwrap()
                .unwrap();
        let dp_other = create_dm(&f.db, f.org, f.author, f.outsider, "wrong pair parent").await;
        let dp = create_dm(&f.db, f.org, f.author, f.viewer, "DM parent").await;
        let dc =
            f.db.create_dm_reply(f.org, f.viewer, f.author, dp, "DM child", 2)
                .await
                .unwrap()
                .unwrap();
        let fp = create_message(&f.db, f.foreign_group, f.foreign, "other org parent").await;
        f.db.create_group_reply(
            f.foreign_group,
            f.foreign_org,
            f.foreign,
            fp,
            "foreign child",
            2,
        )
        .await
        .unwrap()
        .unwrap();
        let isolated = f.db.export_org_snapshot(f.org).await.unwrap();
        assert_eq!(
            isolated["group_message_reply"],
            json!([{"message_id":gc,"parent_id":gp}])
        );
        assert_eq!(
            isolated["dm_message_reply"],
            json!([{"message_id":dc,"parent_id":dp}])
        );
        assert_eq!(archive_version(&isolated), 3);
        let all = f.db.export_snapshot().await.unwrap();
        let rows: Vec<(String, Vec<Value>)> = Database::MIGRATE_TABLES
            .iter()
            .map(|name| (name.to_string(), all[*name].as_array().unwrap().clone()))
            .collect();
        for (table, child, bad_parent) in [
            ("group_message_reply", gc, other),
            ("group_message_reply", gc, 999999),
            ("dm_message_reply", dc, dp_other),
            ("dm_message_reply", dc, dc),
        ] {
            let mut invalid = rows.clone();
            let links = &mut invalid
                .iter_mut()
                .find(|(name, _)| name == table)
                .unwrap()
                .1;
            let link = links.iter_mut().find(|r| r["message_id"] == child).unwrap();
            link["parent_id"] = json!(bad_parent);
            assert!(f.db.import_replace_all(&invalid).await.is_err());
            assert_eq!(f.db.table_rows("group_message_reply").await.unwrap(), 2);
            assert_eq!(f.db.table_rows("dm_message_reply").await.unwrap(), 1);
        }
        f.db.import_replace_all(&rows).await.unwrap();
        assert_eq!(
            f.db.list_messages(f.group, 10)
                .await
                .unwrap()
                .last()
                .unwrap()
                .reply_to,
            Some(gp)
        );
        assert_eq!(
            f.db.list_dm(f.org, f.viewer, f.author, 10)
                .await
                .unwrap()
                .last()
                .unwrap()
                .reply_to,
            Some(dp)
        );
        // v1/v2 import normalizes missing optional tables to empty arrays.
        let mut legacy = rows;
        for (name, data) in &mut legacy {
            if REPLY_TABLES.contains(&name.as_str()) {
                data.clear();
            }
        }
        f.db.import_replace_all(&legacy).await.unwrap();
        assert_eq!(
            f.db.list_messages(f.group, 10)
                .await
                .unwrap()
                .last()
                .unwrap()
                .reply_to,
            None
        );
        assert_eq!(
            f.db.list_dm(f.org, f.viewer, f.author, 10)
                .await
                .unwrap()
                .last()
                .unwrap()
                .reply_to,
            None
        );
    }
}
