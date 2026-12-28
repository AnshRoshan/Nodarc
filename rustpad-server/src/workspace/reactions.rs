//! Scoped group and DM reaction mutations. The existing client wire action is
//! unchanged; new distinct values at the budget receive a clear conflict.
use super::{dm_ctx, err, membership_actor, membership_group, DmQuery};
use crate::{
    auth::{DatabaseBusy, Forbidden},
    crypto,
    database::{Database, ReactionToggle},
};
use serde::Deserialize;
use serde_json::json;
use warp::{http::StatusCode, reply::Response, Rejection};

#[derive(Deserialize)]
struct ReactBody {
    kind: String,
    msg_id: i64,
    emoji: String,
}

pub(super) async fn toggle(
    session: Option<String>,
    db: Database,
    epk: Option<String>,
    content_type: Option<String>,
    raw: bytes::Bytes,
) -> Result<Response, Rejection> {
    let _gate = crate::access_gate().read().await;
    let user = membership_actor(&db, session).await?;
    // The browser's encrypted client sends X-Cortex-EPK and application/json.
    // Plaintext compatibility is JSON only; a form or text/plain cross-site
    // simple request must not toggle a reaction using an ambient cookie.
    let explicit_json = content_type.as_deref().is_some_and(|value| {
        value
            .split(';')
            .next()
            .unwrap_or_default()
            .trim()
            .eq_ignore_ascii_case("application/json")
    });
    if epk.is_none() && !explicit_json {
        return Ok(err(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "reaction requires JSON",
        ));
    }
    let Some(body) =
        crypto::open_request(&epk, &raw).and_then(|b| serde_json::from_slice::<ReactBody>(&b).ok())
    else {
        return Ok(err(StatusCode::BAD_REQUEST, "bad payload"));
    };
    if body.kind != "ws" && body.kind != "dm" {
        return Ok(err(StatusCode::BAD_REQUEST, "bad kind"));
    }
    let emoji = body.emoji.trim();
    if emoji.is_empty() || emoji.chars().count() > 8 {
        return Ok(err(StatusCode::BAD_REQUEST, "bad emoji"));
    }
    let ctx = db
        .reaction_context(&body.kind, body.msg_id)
        .await
        .map_err(|e| warp::reject::custom(DatabaseBusy(e)))?
        .ok_or_else(|| warp::reject::custom(Forbidden))?;
    if body.kind == "ws" {
        let group = membership_group(&db, &user, ctx.0).await?;
        if group.org_id != ctx.1 {
            return Err(warp::reject::custom(Forbidden));
        }
    } else {
        // Only a current participant with access to the DM's organization.
        // Org administrators cannot react to other people's private DMs.
        let peer = if user.id == ctx.0 {
            ctx.2
        } else if user.id == ctx.2 {
            ctx.0
        } else {
            return Err(warp::reject::custom(Forbidden));
        };
        let org = dm_ctx(
            &db,
            &user,
            &DmQuery {
                with: peer,
                org: Some(ctx.1),
            },
        )
        .await?;
        if org != ctx.1 {
            return Err(warp::reject::custom(Forbidden));
        }
    }
    let result = db
        .toggle_reaction(&body.kind, body.msg_id, user.id, emoji, ctx)
        .await
        .map_err(|e| warp::reject::custom(DatabaseBusy(e)))?;
    Ok(super::polls::no_store(match result {
        ReactionToggle::Changed => crypto::seal_reply(&epk, &json!({"ok":true})),
        ReactionToggle::LimitReached => err(
            StatusCode::CONFLICT,
            "This message has reached its distinct reaction limit. You can still add or remove an existing reaction.",
        ),
        ReactionToggle::MessageGone => err(StatusCode::NOT_FOUND, "message not found"),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::database::MAX_DISTINCT_REACTIONS;
    use serde_json::Value;
    use warp::Filter;

    struct Fixture {
        _file: tempfile::NamedTempFile,
        db: Database,
        org: i64,
        group: i64,
        sender: i64,
        recipient: i64,
        group_message: i64,
        dm_message: i64,
    }

    async fn fixture() -> Fixture {
        let file = tempfile::NamedTempFile::new().unwrap();
        let db = Database::new(&format!("sqlite://{}", file.path().display()))
            .await
            .unwrap();
        let org = db
            .create_org("Fixture Team", "fixture-team", 1)
            .await
            .unwrap()
            .id;
        let other = db
            .create_org("Other Team", "other-team", 1)
            .await
            .unwrap()
            .id;
        for (name, role, org_id) in [
            ("sender", "user", Some(org)),
            ("recipient", "user", Some(org)),
            ("outsider", "user", Some(org)),
            ("admin", "admin", Some(org)),
            ("foreign", "user", Some(other)),
        ] {
            db.create_user_if_absent(name, name, "fixture-hash", role, org_id)
                .await
                .unwrap();
            let user = db.get_user_by_email(name).await.unwrap().unwrap();
            db.create_session(
                &format!("fixture-{name}"),
                user.id,
                super::super::now_secs() + 3600,
            )
            .await
            .unwrap();
        }
        let sender = db.get_user_by_email("sender").await.unwrap().unwrap().id;
        let recipient = db.get_user_by_email("recipient").await.unwrap().unwrap().id;
        let group = db
            .create_group(org, "Fixture Group", sender, 1, "group")
            .await
            .unwrap()
            .id;
        db.add_group_member(group, recipient, "member")
            .await
            .unwrap();
        db.create_message(group, sender, "Group message", 1)
            .await
            .unwrap();
        db.create_dm(org, sender, recipient, "Private message", 1)
            .await
            .unwrap();
        let group_message = db.list_messages(group, 1).await.unwrap()[0].id;
        let dm_message = db.list_dm(org, sender, recipient, 1).await.unwrap()[0].id;
        Fixture {
            _file: file,
            db,
            org,
            group,
            sender,
            recipient,
            group_message,
            dm_message,
        }
    }

    async fn react(f: &Fixture, actor: &str, kind: &str, msg_id: i64, emoji: &str) -> StatusCode {
        let api = super::super::routes(f.db.clone(), Default::default(), Default::default(), None)
            .recover(crate::auth::handle_rejection);
        warp::test::request()
            .method("POST")
            .path("/reaction")
            .header("cookie", format!("authpad_session=fixture-{actor}"))
            .json(&json!({"kind":kind,"msg_id":msg_id,"emoji":emoji}))
            .reply(&api)
            .await
            .status()
    }

    async fn read(f: &Fixture, actor: &str, path: &str) -> warp::http::Response<bytes::Bytes> {
        let api = super::super::routes(f.db.clone(), Default::default(), Default::default(), None)
            .recover(crate::auth::handle_rejection);
        warp::test::request()
            .method("GET")
            .path(path)
            .header("cookie", format!("authpad_session=fixture-{actor}"))
            .reply(&api)
            .await
    }

    async fn distinct(f: &Fixture, kind: &str, id: i64) -> i64 {
        sqlx::query_scalar("SELECT COUNT(DISTINCT emoji) FROM reaction WHERE kind=? AND msg_id=?")
            .bind(kind)
            .bind(id)
            .fetch_one(f.db.read_only())
            .await
            .unwrap()
    }

    async fn seed(f: &Fixture, kind: &str, id: i64, n: i64) {
        // Direct fixture inserts also model the historical/import path, which
        // must not be retroactively rewritten by the future admission cap.
        for i in 0..n {
            sqlx::query("INSERT INTO reaction(kind,msg_id,user_id,emoji) VALUES(?,?,?,?)")
                .bind(kind)
                .bind(id)
                .bind(f.sender)
                .bind(format!("r{i:02}"))
                .execute(f.db.write())
                .await
                .unwrap();
        }
    }

    #[tokio::test]
    async fn reaction_plaintext_requires_explicit_json_not_simple_request_body() {
        let f = fixture().await;
        let api = super::super::routes(f.db.clone(), Default::default(), Default::default(), None)
            .recover(crate::auth::handle_rejection);
        let data = json!({"kind":"ws","msg_id":f.group_message,"emoji":"test"}).to_string();
        for mime in [
            None,
            Some("text/plain"),
            Some("application/x-www-form-urlencoded"),
            Some("multipart/form-data; boundary=fixture"),
        ] {
            let mut request = warp::test::request()
                .method("POST")
                .path("/reaction")
                .header("cookie", "authpad_session=fixture-sender")
                .body(&data);
            if let Some(mime) = mime {
                request = request.header("content-type", mime);
            }
            let response = request.reply(&api).await;
            assert_eq!(response.status(), StatusCode::UNSUPPORTED_MEDIA_TYPE);
            assert_eq!(distinct(&f, "ws", f.group_message).await, 0);
        }
        let accepted = warp::test::request()
            .method("POST")
            .path("/reaction")
            .header("cookie", "authpad_session=fixture-sender")
            .header("content-type", "application/json; charset=utf-8")
            .body(&data)
            .reply(&api)
            .await;
        assert_eq!(accepted.status(), StatusCode::OK);
        assert_eq!(distinct(&f, "ws", f.group_message).await, 1);
        // An explicit encryption header does not make plaintext a valid
        // envelope. The real encFetch client sends both headers and seals it.
        let invalid = warp::test::request()
            .method("POST")
            .path("/reaction")
            .header("cookie", "authpad_session=fixture-sender")
            .header("X-Cortex-EPK", "not-an-encryption-key")
            .header("content-type", "text/plain")
            .body(&data)
            .reply(&api)
            .await;
        assert_eq!(invalid.status(), StatusCode::BAD_REQUEST);
        assert_eq!(distinct(&f, "ws", f.group_message).await, 1);
    }

    #[tokio::test]
    async fn reaction_limit_concurrent_additions_and_existing_values() {
        let f = fixture().await;
        let id = f.group_message;
        seed(&f, "ws", id, MAX_DISTINCT_REACTIONS - 1).await;
        let (a, b) = tokio::join!(
            react(&f, "sender", "ws", id, "lastA"),
            react(&f, "recipient", "ws", id, "lastB")
        );
        assert!(
            (a == StatusCode::OK && b == StatusCode::CONFLICT)
                || (a == StatusCode::CONFLICT && b == StatusCode::OK)
        );
        assert_eq!(distinct(&f, "ws", id).await, MAX_DISTINCT_REACTIONS);
        assert_eq!(
            react(&f, "recipient", "ws", id, "r00").await,
            StatusCode::OK
        );
        assert_eq!(react(&f, "sender", "ws", id, "r00").await, StatusCode::OK);
        assert_eq!(
            react(&f, "sender", "ws", id, "new").await,
            StatusCode::CONFLICT
        );
        assert_eq!(
            react(&f, "recipient", "ws", id, "r00").await,
            StatusCode::OK
        );
        assert_eq!(react(&f, "sender", "ws", id, "new").await, StatusCode::OK);
        assert_eq!(distinct(&f, "ws", id).await, MAX_DISTINCT_REACTIONS);
        for actor in ["outsider", "foreign"] {
            assert_eq!(
                react(&f, actor, "ws", id, "new").await,
                StatusCode::FORBIDDEN
            );
        }
        // Even cached group membership cannot authorize a later reaction.
        assert!(f.db.is_group_member(f.group, f.recipient).await.unwrap());
        f.db.remove_group_member(f.group, f.recipient)
            .await
            .unwrap();
        assert_eq!(
            react(&f, "recipient", "ws", id, "new").await,
            StatusCode::FORBIDDEN
        );
    }

    #[tokio::test]
    async fn legacy_reaction_overflow_preserves_every_tally_and_can_shrink() {
        let f = fixture().await;
        let id = f.group_message;
        seed(&f, "ws", id, MAX_DISTINCT_REACTIONS + 3).await;
        assert_eq!(
            react(&f, "recipient", "ws", id, "r34").await,
            StatusCode::OK
        );
        assert_eq!(
            react(&f, "recipient", "ws", id, "new").await,
            StatusCode::CONFLICT
        );
        let response = read(&f, "recipient", &format!("/chat?group_id={}", f.group)).await;
        assert_eq!(response.status(), StatusCode::OK);
        let data: Value = serde_json::from_slice(response.body()).unwrap();
        assert_eq!(data["reaction_limit"], json!(32));
        let message = &data["messages"][0];
        assert_eq!(message["reaction_overflow"], json!(3));
        let tallies = message["reactions"].as_array().unwrap();
        assert_eq!(tallies.len(), 35);
        assert_eq!(tallies[0], json!({"emoji":"r00","count":1,"mine":false}));
        assert_eq!(tallies[34], json!({"emoji":"r34","count":2,"mine":true}));
        for name in ["r00", "r01", "r02", "r03"] {
            assert_eq!(react(&f, "sender", "ws", id, name).await, StatusCode::OK);
        }
        assert_eq!(distinct(&f, "ws", id).await, 31);
        assert_eq!(
            react(&f, "recipient", "ws", id, "new").await,
            StatusCode::OK
        );
        let after = read(&f, "recipient", &format!("/chat?group_id={}", f.group)).await;
        let after: Value = serde_json::from_slice(after.body()).unwrap();
        assert_eq!(after["messages"][0]["reaction_overflow"], json!(0));
    }

    async fn bounded_read(f: &Fixture, path: &str) -> Value {
        let api = super::super::routes(f.db.clone(),Default::default(),Default::default(),None)
            .recover(crate::auth::handle_rejection);
        let response = warp::test::request().path(path)
            .header("cookie","authpad_session=fixture-recipient")
            .header("x-cortex-reaction-pages","1")
            .reply(&api).await;
        assert_eq!(response.status(),StatusCode::OK);
        assert_eq!(response.headers()["cache-control"],"no-store");
        serde_json::from_slice(response.body()).unwrap()
    }

    async fn reaction_page(f: &Fixture, actor: &str, kind: &str, id: i64, offset: i64)
        -> warp::http::Response<bytes::Bytes> {
        let api = super::super::routes(f.db.clone(),Default::default(),Default::default(),None)
            .recover(crate::auth::handle_rejection);
        warp::test::request().method("POST").path("/reaction/page")
            .header("cookie",format!("authpad_session=fixture-{actor}"))
            .json(&json!({"kind":kind,"msg_id":id,"offset":offset}))
            .reply(&api).await
    }

    #[tokio::test]
    async fn bounded_live_history_and_page_agree_without_changing_legacy_reads() {
        let f=fixture().await;
        seed(&f,"ws",f.group_message,70).await;
        seed(&f,"dm",f.dm_message,35).await;
        assert_eq!(f.group_message,f.dm_message);
        for (live,history,total) in [
            (format!("/chat?group_id={}",f.group), format!("/chat-history/groups/{}",f.group),70),
            (format!("/dm?with={}",f.sender), format!("/chat-history/dms/{}",f.sender),35),
        ] {
            let a=bounded_read(&f,&live).await;
            let b=bounded_read(&f,&history).await;
            for page in [&a,&b] {
                let m=&page["messages"][0];
                assert_eq!(page["reaction_limit"],json!(32));
                assert_eq!(m["reactions"].as_array().unwrap().len(),32);
                assert_eq!(m["reaction_overflow"],json!(total-32));
                assert_eq!(m["reaction_next_offset"],json!(32));
            }
            assert_eq!(a["messages"][0]["reactions"],b["messages"][0]["reactions"]);
            let old=read(&f,"recipient",&live).await;
            assert_eq!(serde_json::from_slice::<Value>(old.body()).unwrap()["messages"][0]["reactions"].as_array().unwrap().len(),total as usize);
        }
        let mut offset=32;
        let mut emojis:Vec<String>=Vec::new();
        loop {
            let result=reaction_page(&f,"recipient","ws",f.group_message,offset).await;
            assert_eq!(result.status(),StatusCode::OK);
            let page:Value=serde_json::from_slice(result.body()).unwrap();
            emojis.extend(page["reactions"].as_array().unwrap().iter().map(|row|row["emoji"].as_str().unwrap().to_owned()));
            if let Some(next)=page["reaction_next_offset"].as_i64() { offset=next; }
            else { assert_eq!(page["reaction_overflow"],json!(0));break; }
        }
        assert_eq!(emojis,(32..70).map(|n|format!("r{n:02}")).collect::<Vec<_>>());
        let dm=reaction_page(&f,"recipient","dm",f.dm_message,32).await;
        let data:Value=serde_json::from_slice(dm.body()).unwrap();
        assert_eq!(data["reactions"].as_array().unwrap().len(),3);
        assert_eq!(data["reaction_next_offset"],Value::Null);
        assert_eq!(distinct(&f,"ws",f.group_message).await,70);
    }

    #[tokio::test]
    async fn reaction_pages_require_current_scope_and_validate_offset() {
        let f=fixture().await;
        seed(&f,"ws",f.group_message,40).await;
        seed(&f,"dm",f.dm_message,40).await;
        assert_eq!(reaction_page(&f,"recipient","ws",f.group_message,-1).await.status(),StatusCode::BAD_REQUEST);
        assert_eq!(reaction_page(&f,"recipient","ws",f.group_message,i64::MAX).await.status(),StatusCode::BAD_REQUEST);
        for (actor,kind,id) in [
            ("outsider","ws",f.group_message),
            ("foreign","ws",f.group_message),
            ("admin","dm",f.dm_message),
            ("outsider","dm",f.dm_message),
        ] {
            assert_eq!(reaction_page(&f,actor,kind,id,32).await.status(),StatusCode::FORBIDDEN);
        }
        f.db.remove_group_member(f.group,f.recipient).await.unwrap();
        assert_eq!(reaction_page(&f,"recipient","ws",f.group_message,32).await.status(),StatusCode::FORBIDDEN);
        f.db.delete_session("fixture-recipient").await.unwrap();
        assert_eq!(reaction_page(&f,"recipient","dm",f.dm_message,32).await.status(),StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn dm_reaction_budget_is_separate_and_only_current_participants_can_read_or_toggle() {
        let f = fixture().await;
        assert_eq!(f.group_message, f.dm_message); // separate message tables can reuse IDs
        seed(&f, "ws", f.group_message, MAX_DISTINCT_REACTIONS).await;
        let id = f.dm_message;
        assert_eq!(react(&f, "sender", "dm", id, "first").await, StatusCode::OK);
        seed(&f, "dm", id, MAX_DISTINCT_REACTIONS - 1).await;
        assert_eq!(
            react(&f, "recipient", "dm", id, "new").await,
            StatusCode::CONFLICT
        );
        assert_eq!(
            react(&f, "recipient", "dm", id, "r00").await,
            StatusCode::OK
        );
        for actor in ["outsider", "admin", "foreign"] {
            assert_eq!(
                react(&f, actor, "dm", id, "first").await,
                StatusCode::FORBIDDEN
            );
        }
        let path = format!("/dm?with={}", f.sender);
        let response = read(&f, "recipient", &path).await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()["cache-control"], "no-store");
        let data: Value = serde_json::from_slice(response.body()).unwrap();
        assert_eq!(
            data["messages"][0]["reactions"][0],
            json!({"emoji":"first","count":1,"mine":false})
        );
        assert_eq!(
            data["messages"][0]["reactions"][1],
            json!({"emoji":"r00","count":2,"mine":true})
        );
        f.db.delete_session("fixture-recipient").await.unwrap();
        assert_eq!(
            read(&f, "recipient", &path).await.status(),
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            react(&f, "recipient", "dm", id, "r00").await,
            StatusCode::UNAUTHORIZED
        );
    }

    #[tokio::test]
    async fn reaction_projection_does_not_read_history_or_other_room_and_deleted_message_cannot_gain_reaction(
    ) {
        let f = fixture().await;
        let id = f.group_message;
        seed(&f, "ws", id, 1).await;
        let context = f.db.reaction_context("ws", id).await.unwrap().unwrap();
        let another =
            f.db.create_group(f.org, "Other Room", f.sender, 1, "group")
                .await
                .unwrap();
        f.db.create_message(another.id, f.sender, "Outside this room", 1)
            .await
            .unwrap();
        let foreign_page = f.db.list_messages(another.id, 1).await.unwrap();
        seed(&f, "ws", foreign_page[0].id, 1).await;
        f.db.create_message(f.group, f.sender, "Current page", 2)
            .await
            .unwrap();
        let own_page = f.db.list_messages(f.group, 1).await.unwrap();
        seed(&f, "ws", own_page[0].id, 1).await;
        let mut requested = foreign_page;
        requested.extend(own_page.clone());
        let projected =
            f.db.reactions_for_group(f.group, f.org, f.sender, &requested)
                .await
                .unwrap();
        assert_eq!(projected.len(), 1);
        assert!(projected.contains_key(&own_page[0].id));
        assert!(f.db.delete_message(id, f.sender, false).await.unwrap());
        assert_eq!(
            f.db.toggle_reaction("ws", id, f.sender, "late", context)
                .await
                .unwrap(),
            ReactionToggle::MessageGone
        );
        assert_eq!(distinct(&f, "ws", id).await, 0);
    }
}
