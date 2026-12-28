//! Scoped human-only poll mutations. No agent credentials, external services,
//! recipient notifications, or implicit votes.
use super::{epk_header, err, now_secs, scope_ok, with_db};
use crate::{
    auth::{DatabaseBusy, Forbidden, Unauthorized, SESSION_COOKIE},
    crypto,
    database::{valid_poll, Database, Group, User},
};
use serde::Deserialize;
use serde_json::json;
use warp::{http::StatusCode, reply::Response, Filter, Rejection};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CreatePoll {
    question: String,
    options: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Vote {
    position: i64,
}

fn body<T: serde::de::DeserializeOwned>(epk: &Option<String>, raw: &bytes::Bytes) -> Option<T> {
    crypto::open_request(epk, raw).and_then(|data| serde_json::from_slice(&data).ok())
}

pub(super) async fn actor(
    db: &Database,
    session: Option<String>,
) -> Result<crate::database::User, Rejection> {
    let token = session.ok_or_else(|| warp::reject::custom(Unauthorized))?;
    db.fresh_session_user(&token, now_secs())
        .await
        .map_err(|e| warp::reject::custom(DatabaseBusy(e)))?
        .ok_or_else(|| warp::reject::custom(Unauthorized))
}

/// Call only under the access gate with a freshly resolved actor. A
/// positive group membership cache entry may have been filled by an older
/// ungated request, so poll read/vote/create must not trust that cache.
pub(super) async fn group_for_actor(
    db: &Database,
    user: &User,
    group_id: i64,
) -> Result<Group, Rejection> {
    let group = db
        .get_group(group_id)
        .await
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
    let member = if group.scope == "group" {
        let exists: i64 = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM group_member WHERE group_id=?1 AND user_id=?2)",
        )
        .bind(group.id)
        .bind(user.id)
        .fetch_one(db.read_only())
        .await
        .map_err(|e| warp::reject::custom(DatabaseBusy(e.into())))?;
        exists != 0
    } else {
        false
    };
    if scope_ok(&group.scope, group.created_by, user.id, member) {
        Ok(group)
    } else {
        Err(warp::reject::custom(Forbidden))
    }
}

pub(super) fn no_store(mut response: Response) -> Response {
    response.headers_mut().insert(
        warp::http::header::CACHE_CONTROL,
        warp::http::HeaderValue::from_static("no-store"),
    );
    response
}

const ARCHIVE_TABLES: [&str; 2] = ["group_poll_option", "group_poll_vote"];

pub(super) fn archive_version(tables: &serde_json::Map<String, serde_json::Value>) -> i64 {
    if ARCHIVE_TABLES.iter().any(|name| {
        tables
            .get(*name)
            .and_then(|v| v.as_array())
            .is_some_and(|rows| !rows.is_empty())
    }) {
        2
    } else {
        1
    }
}

pub(super) fn valid_archive_tables(manifest: &serde_json::Value) -> bool {
    let Some(version @ (1 | 2 | 3 | 4)) = manifest["cortex_export"].as_i64() else {
        return false;
    };
    ARCHIVE_TABLES
        .iter()
        .all(|name| match manifest["tables"].get(*name) {
            Some(value) => value
                .as_array()
                .is_some_and(|rows| version >= 2 || rows.is_empty()),
            None => version == 1,
        })
}

async fn create(
    group_id: i64,
    session: Option<String>,
    db: Database,
    epk: Option<String>,
    raw: bytes::Bytes,
) -> Result<Response, Rejection> {
    let _gate = crate::access_gate().read().await;
    let user = actor(&db, session).await?;
    let group = group_for_actor(&db, &user, group_id).await?;
    if group.scope != "group" {
        return Ok(err(
            StatusCode::FORBIDDEN,
            "polls are only available in shared groups",
        ));
    }
    let Some(request) = body::<CreatePoll>(&epk, &raw) else {
        return Ok(err(StatusCode::BAD_REQUEST, "bad poll payload"));
    };
    let question = request.question.trim();
    let options: Vec<String> = request
        .options
        .into_iter()
        .map(|s| s.trim().to_string())
        .collect();
    if !valid_poll(question, &options) {
        return Ok(err(
            StatusCode::BAD_REQUEST,
            "a poll requires a question and 2–6 distinct options",
        ));
    }
    let id = db
        .create_group_poll(group_id, user.id, question, &options, now_secs())
        .await
        .map_err(|e| warp::reject::custom(DatabaseBusy(e)))?;
    Ok(no_store(crypto::seal_reply(
        &epk,
        &json!({"message_id":id}),
    )))
}

async fn vote(
    group_id: i64,
    message_id: i64,
    session: Option<String>,
    db: Database,
    epk: Option<String>,
    raw: bytes::Bytes,
) -> Result<Response, Rejection> {
    let _gate = crate::access_gate().read().await;
    let user = actor(&db, session).await?;
    let group = group_for_actor(&db, &user, group_id).await?;
    if group.scope != "group" {
        return Ok(err(
            StatusCode::FORBIDDEN,
            "polls are only available in shared groups",
        ));
    }
    let Some(request) = body::<Vote>(&epk, &raw) else {
        return Ok(err(StatusCode::BAD_REQUEST, "bad vote payload"));
    };
    if !(1..=6).contains(&request.position) {
        return Ok(err(StatusCode::BAD_REQUEST, "invalid option"));
    }
    let voted = db
        .vote_group_poll(group_id, message_id, user.id, request.position)
        .await
        .map_err(|e| warp::reject::custom(DatabaseBusy(e)))?;
    if !voted {
        return Ok(err(StatusCode::NOT_FOUND, "poll or option not found"));
    }
    Ok(no_store(crypto::seal_reply(&epk, &json!({"ok":true}))))
}

async fn withdraw_vote(
    group_id: i64,
    message_id: i64,
    session: Option<String>,
    db: Database,
    epk: Option<String>,
) -> Result<Response, Rejection> {
    let _gate = crate::access_gate().read().await;
    let user = actor(&db, session).await?;
    let group = group_for_actor(&db, &user, group_id).await?;
    if group.scope != "group" {
        return Ok(err(StatusCode::FORBIDDEN, "polls are only available in shared groups"));
    }
    let withdrawn = db.withdraw_group_poll_vote(group_id, message_id, user.id)
        .await
        .map_err(|e| warp::reject::custom(DatabaseBusy(e)))?;
    if !withdrawn {
        return Ok(err(StatusCode::NOT_FOUND, "poll not found"));
    }
    Ok(no_store(crypto::seal_reply(&epk, &json!({"ok":true}))))
}

pub(super) fn routes(
    db: Database,
) -> impl Filter<Extract = (Response,), Error = Rejection> + Clone {
    // Non-simple requests only (same-site, HttpOnly session cookie and this
    // custom header); body limit covers the ECIES envelope, not just JSON.
    let create_poll = warp::path!("group-polls" / i64)
        .and(warp::post())
        .and(warp::header::exact("x-cortex-poll-action", "1"))
        .and(warp::cookie::optional::<String>(SESSION_COOKIE))
        .and(with_db(db.clone()))
        .and(epk_header())
        .and(warp::body::content_length_limit(16 * 1024))
        .and(warp::body::bytes())
        .and_then(create);
    let vote_poll = warp::path!("group-polls" / i64 / i64 / "vote")
        .and(warp::post())
        .and(warp::header::exact("x-cortex-poll-action", "1"))
        .and(warp::cookie::optional::<String>(SESSION_COOKIE))
        .and(with_db(db.clone()))
        .and(epk_header())
        .and(warp::body::content_length_limit(16 * 1024))
        .and(warp::body::bytes())
        .and_then(vote);
    // The bodyless DELETE is also explicit and non-simple; no user ID or
    // optional payload can cause another voter's choice to be withdrawn.
    let withdraw_poll = warp::path!("group-polls" / i64 / i64 / "vote")
        .and(warp::delete())
        .and(warp::header::exact("x-cortex-poll-action", "1"))
        .and(warp::cookie::optional::<String>(SESSION_COOKIE))
        .and(with_db(db))
        .and(epk_header())
        .and_then(withdraw_vote);
    create_poll.or(vote_poll).unify().or(withdraw_poll).unify().boxed()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    async fn fixture() -> (tempfile::NamedTempFile, Database, i64, i64, i64, i64) {
        let file = tempfile::NamedTempFile::new().unwrap();
        let db = Database::new(&format!("sqlite://{}", file.path().display()))
            .await
            .unwrap();
        let org = db.create_org("Team", "team", 1).await.unwrap();
        let foreign = db.create_org("Other", "other", 1).await.unwrap();
        for (name, role, org_id) in [
            ("owner", "root", None),
            ("creator", "user", Some(org.id)),
            ("voter", "user", Some(org.id)),
            ("outsider", "user", Some(org.id)),
            ("foreign", "user", Some(foreign.id)),
        ] {
            db.create_user_if_absent(name, name, "test-hash", role, org_id)
                .await
                .unwrap();
            let user = db.get_user_by_email(name).await.unwrap().unwrap();
            db.create_session(&format!("test-{name}"), user.id, now_secs() + 3600)
                .await
                .unwrap();
        }
        let creator = db.get_user_by_email("creator").await.unwrap().unwrap();
        let voter = db.get_user_by_email("voter").await.unwrap().unwrap();
        let group = db
            .create_group(org.id, "Decisions", creator.id, 1, "group")
            .await
            .unwrap();
        db.add_group_member(group.id, voter.id, "member")
            .await
            .unwrap();
        let another = db
            .create_group(org.id, "Another", creator.id, 1, "group")
            .await
            .unwrap();
        db.add_group_member(another.id, voter.id, "member")
            .await
            .unwrap();
        (file, db, group.id, another.id, voter.id, org.id)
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
            .header("cookie", format!("authpad_session=test-{user}"))
            .header("x-cortex-poll-action", "1")
            .json(&payload)
            .reply(&api)
            .await
    }

    async fn group_chat(db: &Database, group: i64, user: &str) -> Value {
        let api = super::super::routes(db.clone(), Default::default(), Default::default(), None)
            .recover(crate::auth::handle_rejection);
        let response = warp::test::request()
            .method("GET")
            .path(&format!("/chat?group_id={group}"))
            .header("cookie", format!("authpad_session=test-{user}"))
            .reply(&api)
            .await;
        assert_eq!(response.status(), StatusCode::OK);
        serde_json::from_slice(response.body()).unwrap()
    }

    #[test]
    fn native_poll_archive_version_refuses_lossy_or_partial_formats() {
        let empty = json!({"cortex_export":1,"tables":{}});
        let populated =
            json!({"cortex_export":2,"tables":{"group_poll_option":[{}],"group_poll_vote":[]}});
        assert!(valid_archive_tables(&empty));
        assert!(valid_archive_tables(&populated));
        assert_eq!(archive_version(empty["tables"].as_object().unwrap()), 1);
        assert_eq!(archive_version(populated["tables"].as_object().unwrap()), 2);
        assert!(!valid_archive_tables(
            &json!({"cortex_export":1,"tables":{"group_poll_option":[{}]}})
        ));
        assert!(!valid_archive_tables(
            &json!({"cortex_export":2,"tables":{"group_poll_option":[{}]}})
        ));
        assert!(!valid_archive_tables(
            &json!({"cortex_export":1,"tables":{"group_poll_option":{}}})
        ));
    }

    #[tokio::test]
    async fn native_poll_routes_enforce_one_scoped_choice_and_no_identity_disclosure() {
        let (_file, db, group, other, voter, _) = fixture().await;
        let path = format!("/group-polls/{group}");
        let data = json!({"question":"Decide","options":["Yes","No"]});
        for user in ["outsider", "foreign"] {
            let response = post(&db, &path, user, data.clone()).await;
            assert_eq!(response.status(), StatusCode::FORBIDDEN);
        }
        assert_eq!(
            post(
                &db,
                &path,
                "creator",
                json!({"question":"Decide","options":["Yes","yes"]})
            )
            .await
            .status(),
            StatusCode::BAD_REQUEST
        );
        assert_eq!(db.table_rows("group_poll_option").await.unwrap(), 0);
        let create = post(&db, &path, "creator", data).await;
        assert_eq!(create.status(), StatusCode::OK);
        let message = serde_json::from_slice::<Value>(create.body()).unwrap()["message_id"]
            .as_i64()
            .unwrap();
        let vote = format!("/group-polls/{group}/{message}/vote");
        assert_eq!(
            post(
                &db,
                &format!("/group-polls/{other}/{message}/vote"),
                "voter",
                json!({"position":1})
            )
            .await
            .status(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            post(&db, &vote, "voter", json!({"position":6}))
                .await
                .status(),
            StatusCode::NOT_FOUND
        );
        for user in ["outsider", "foreign"] {
            assert_eq!(
                post(&db, &vote, user, json!({"position":1})).await.status(),
                StatusCode::FORBIDDEN
            );
        }
        for position in [1, 1, 2] {
            assert_eq!(
                post(&db, &vote, "voter", json!({"position":position}))
                    .await
                    .status(),
                StatusCode::OK
            );
        }
        assert_eq!(
            post(&db, &vote, "creator", json!({"position":1}))
                .await
                .status(),
            StatusCode::OK
        );
        let messages = group_chat(&db, group, "voter").await;
        assert_eq!(messages["messages"][0]["body"], json!("Decide"));
        let poll = &messages["messages"][0]["poll"];
        assert_eq!(
            poll,
            &json!({
                "my_choice":2,"options":[
                    {"position":1,"label":"Yes","votes":1},
                    {"position":2,"label":"No","votes":1}
                ]
            })
        );
        assert_eq!(
            group_chat(&db, group, "creator").await["messages"][0]["poll"]["my_choice"],
            json!(1)
        );
        let creator = db.get_user_by_email("creator").await.unwrap().unwrap();
        assert!(!db
            .edit_message(message, creator.id, "changed", 2)
            .await
            .unwrap());
        db.remove_group_member(group, voter).await.unwrap();
        assert_eq!(
            post(&db, &vote, "voter", json!({"position":1}))
                .await
                .status(),
            StatusCode::FORBIDDEN
        );
        db.clear_messages(group).await.unwrap();
        assert_eq!(db.table_rows("group_poll_option").await.unwrap(), 0);
        assert_eq!(db.table_rows("group_poll_vote").await.unwrap(), 0);
    }

    async fn withdraw(
        db: &Database, path: &str, user: &str,
    ) -> warp::http::Response<bytes::Bytes> {
        let api = super::super::routes(db.clone(), Default::default(), Default::default(), None)
            .recover(crate::auth::handle_rejection);
        warp::test::request().method("DELETE").path(path)
            .header("cookie", format!("authpad_session=test-{user}"))
            .header("x-cortex-poll-action", "1")
            .reply(&api).await
    }

    #[tokio::test]
    async fn native_poll_withdrawal_is_idempotent_current_actor_only_and_scoped() {
        use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
        let (_file, db, group, other, voter, _) = fixture().await;
        let creator = db.get_user_by_email("creator").await.unwrap().unwrap();
        let message = db.create_group_poll(group, creator.id, "Decide",
            &["Yes".into(), "No".into()], 1).await.unwrap();
        let vote = format!("/group-polls/{group}/{message}/vote");
        assert_eq!(post(&db, &vote, "creator", json!({"position":1})).await.status(), StatusCode::OK);
        assert_eq!(post(&db, &vote, "voter", json!({"position":2})).await.status(), StatusCode::OK);
        assert_eq!(db.table_rows("group_poll_vote").await.unwrap(), 2);

        for user in ["outsider", "foreign"] {
            assert_eq!(withdraw(&db, &vote, user).await.status(), StatusCode::FORBIDDEN);
        }
        assert_eq!(
            withdraw(&db, &format!("/group-polls/{other}/{message}/vote"), "voter").await.status(),
            StatusCode::NOT_FOUND
        );
        db.create_message(group, creator.id, "An ordinary message", 2).await.unwrap();
        let ordinary = db.group_last_msg(group).await.unwrap().unwrap().0;
        assert_eq!(
            withdraw(&db, &format!("/group-polls/{group}/{ordinary}/vote"), "voter").await.status(),
            StatusCode::NOT_FOUND
        );
        let api = super::super::routes(db.clone(), Default::default(), Default::default(), None)
            .recover(crate::auth::handle_rejection);
        let missing_marker = warp::test::request().method("DELETE").path(&vote)
            .header("cookie", "authpad_session=test-voter").reply(&api).await;
        assert!(!missing_marker.status().is_success());
        let unauthenticated = warp::test::request().method("DELETE").path(&vote)
            .header("x-cortex-poll-action", "1").reply(&api).await;
        assert_eq!(unauthenticated.status(), StatusCode::UNAUTHORIZED);
        // Even a root owner without a vote cannot withdraw someone else's.
        assert_eq!(withdraw(&db, &vote, "owner").await.status(), StatusCode::OK);
        assert_eq!(db.table_rows("group_poll_vote").await.unwrap(), 2);

        let client = p256::SecretKey::random(&mut rand::thread_rng());
        let epk = B64.encode(client.public_key().to_sec1_bytes());
        let encrypted = warp::test::request().method("DELETE").path(&vote)
            .header("cookie", "authpad_session=test-voter")
            .header("x-cortex-poll-action", "1")
            .header("x-cortex-epk", epk.as_str())
            .reply(&api).await;
        assert_eq!(encrypted.status(), StatusCode::OK);
        assert_eq!(encrypted.headers().get("cache-control").unwrap(), "no-store");
        let sealed: crypto::Envelope = serde_json::from_slice(encrypted.body()).unwrap();
        let receipt: Value = serde_json::from_slice(&crypto::keys().open(&epk, &sealed).unwrap()).unwrap();
        assert_eq!(receipt, json!({"ok":true}));
        assert_eq!(withdraw(&db, &vote, "voter").await.status(), StatusCode::OK);
        assert_eq!(db.table_rows("group_poll_vote").await.unwrap(), 1);
        let current = group_chat(&db, group, "voter").await;
        assert_eq!(current["messages"][0]["poll"], json!({
            "my_choice":null,"options":[
                {"position":1,"label":"Yes","votes":1},
                {"position":2,"label":"No","votes":0}
            ]
        }));
        assert_eq!(group_chat(&db, group, "creator").await["messages"][0]["poll"]["my_choice"], json!(1));

        // A member who loses access cannot withdraw the old vote, even if
        // their positive membership entry was previously cached.
        assert_eq!(post(&db, &vote, "voter", json!({"position":1})).await.status(), StatusCode::OK);
        assert!(db.is_group_member(group, voter).await.unwrap());
        sqlx::query("DELETE FROM group_member WHERE group_id=?1 AND user_id=?2")
            .bind(group).bind(voter).execute(db.write()).await.unwrap();
        assert!(db.is_group_member(group, voter).await.unwrap(), "fixture requires stale positive membership");
        assert_eq!(withdraw(&db, &vote, "voter").await.status(), StatusCode::FORBIDDEN);
        assert_eq!(db.table_rows("group_poll_vote").await.unwrap(), 2);
        assert_eq!(group_chat(&db, group, "creator").await["messages"][0]["poll"]["options"][0]["votes"], json!(2));
    }

    #[tokio::test]
    async fn native_poll_routes_refuse_an_intentionally_stale_positive_membership() {
        let (_file, db, group, _, voter, _) = fixture().await;
        let creator = db.get_user_by_email("creator").await.unwrap().unwrap();
        let id = db
            .create_group_poll(
                group,
                creator.id,
                "Ship?",
                &["Now".into(), "Later".into()],
                1,
            )
            .await
            .unwrap();
        // Simulate a stale cache fill crossing the membership removal.
        assert!(db.is_group_member(group, voter).await.unwrap());
        sqlx::query("DELETE FROM group_member WHERE group_id=?1 AND user_id=?2")
            .bind(group)
            .bind(voter)
            .execute(db.write())
            .await
            .unwrap();
        assert!(
            db.is_group_member(group, voter).await.unwrap(),
            "fixture requires stale positive membership"
        );
        let path = format!("/group-polls/{group}");
        assert_eq!(
            post(
                &db,
                &path,
                "voter",
                json!({"question":"No","options":["A","B"]})
            )
            .await
            .status(),
            StatusCode::FORBIDDEN
        );
        let vote = format!("/group-polls/{group}/{id}/vote");
        assert_eq!(
            post(&db, &vote, "voter", json!({"position":1}))
                .await
                .status(),
            StatusCode::FORBIDDEN
        );
        let api = super::super::routes(db.clone(), Default::default(), Default::default(), None)
            .recover(crate::auth::handle_rejection);
        let response = warp::test::request()
            .method("GET")
            .path(&format!("/chat?group_id={group}"))
            .header("cookie", "authpad_session=test-voter")
            .reply(&api)
            .await;
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        assert_eq!(db.table_rows("group_poll_vote").await.unwrap(), 0);
    }

    #[tokio::test]
    async fn native_poll_archive_scopes_preserve_rows_and_reject_invalid_options() {
        let (_file, db, group, other, voter, org) = fixture().await;
        let creator = db.get_user_by_email("creator").await.unwrap().unwrap();
        let id = db
            .create_group_poll(
                group,
                creator.id,
                "Ship?",
                &["Now".into(), "Later".into()],
                1,
            )
            .await
            .unwrap();
        let _other_id = db
            .create_group_poll(other, creator.id, "Also?", &["Yes".into(), "No".into()], 1)
            .await
            .unwrap();
        assert!(db.vote_group_poll(group, id, voter, 2).await.unwrap());
        let (_, polls) = db
            .list_messages_with_polls(group, voter, 300)
            .await
            .unwrap();
        assert_eq!(polls[&id].my_choice, Some(2));
        let snapshot = db.export_org_snapshot(org).await.unwrap();
        assert_eq!(snapshot["group_poll_option"].as_array().unwrap().len(), 4);
        assert_eq!(snapshot["group_poll_vote"].as_array().unwrap().len(), 1);
        let foreign = db
            .get_user_by_email("foreign")
            .await
            .unwrap()
            .unwrap()
            .org_id
            .unwrap();
        let isolated = db.export_org_snapshot(foreign).await.unwrap();
        assert_eq!(isolated["group_poll_option"], json!([]));
        assert_eq!(isolated["group_poll_vote"], json!([]));

        let all = db.export_snapshot().await.unwrap();
        let mut rows: Vec<(String, Vec<Value>)> = Database::MIGRATE_TABLES
            .iter()
            .map(|name| (name.to_string(), all[*name].as_array().unwrap().clone()))
            .collect();
        let mut invalid = rows.clone();
        invalid
            .iter_mut()
            .find(|(name, _)| name == "group_poll_option")
            .unwrap()
            .1
            .retain(|v| v["message_id"] != json!(id) || v["position"] != json!(1));
        assert!(db.import_replace_all(&invalid).await.is_err());
        assert_eq!(db.table_rows("group_poll_option").await.unwrap(), 4);
        // SQLite NOCASE is ASCII-only, while creation rejects Unicode
        // lowercase-equivalent choices. Archives must obey the same rule.
        let mut unicode_duplicate = rows.clone();
        for row in &mut unicode_duplicate
            .iter_mut()
            .find(|(name, _)| name == "group_poll_option")
            .unwrap()
            .1
        {
            if row["message_id"] == json!(id) {
                row["label"] = if row["position"] == json!(1) {
                    json!("Ä")
                } else {
                    json!("ä")
                };
            }
        }
        assert!(db.import_replace_all(&unicode_duplicate).await.is_err());
        for label in ["bad\u{00a0}", "bad\u{0007}label"] {
            let mut malformed = rows.clone();
            let option = malformed
                .iter_mut()
                .find(|(name, _)| name == "group_poll_option")
                .unwrap()
                .1
                .iter_mut()
                .find(|row| row["message_id"] == json!(id))
                .unwrap();
            option["label"] = json!(label);
            assert!(db.import_replace_all(&malformed).await.is_err());
        }
        let mut malformed = rows.clone();
        let question = malformed
            .iter_mut()
            .find(|(name, _)| name == "message")
            .unwrap()
            .1
            .iter_mut()
            .find(|row| row["id"] == json!(id))
            .unwrap();
        question["body"] = json!("bad\nquestion");
        assert!(db.import_replace_all(&malformed).await.is_err());
        let (_, still_valid) = db
            .list_messages_with_polls(group, voter, 300)
            .await
            .unwrap();
        assert_eq!(still_valid[&id].my_choice, Some(2));
        assert_eq!(still_valid[&id].options[1].votes, 1);

        db.import_replace_all(&rows).await.unwrap();
        let (_, restored) = db
            .list_messages_with_polls(group, voter, 300)
            .await
            .unwrap();
        assert_eq!(restored[&id].my_choice, Some(2));
        assert_eq!(restored[&id].options[1].votes, 1);
        // Old archives have empty poll tables after HTTP importer normalization.
        for (name, data) in &mut rows {
            if name == "group_poll_option" || name == "group_poll_vote" {
                data.clear();
            }
        }
        db.import_replace_all(&rows).await.unwrap();
        assert!(db
            .list_messages_with_polls(group, voter, 300)
            .await
            .unwrap()
            .1
            .is_empty());
    }
}
