//! Privacy-preserving, read-only search in ONE human conversation. Search
//! terms stay in the request body (optionally encrypted), never the URL.

use super::{dm_ctx, epk_header, err, polls, with_db, DmQuery};
use crate::{
    auth::{DatabaseBusy, Forbidden, SESSION_COOKIE},
    crypto,
    database::{Database, SearchRequest},
};
use serde::Deserialize;
use warp::{http::StatusCode, reply::Response, Filter, Rejection};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct GroupQuery {
    query: String,
    before_id: Option<i64>,
    limit: Option<i64>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DmSearchQuery {
    query: String,
    before_id: Option<i64>,
    limit: Option<i64>,
    org: Option<i64>,
}

fn invalid_query() -> Response {
    polls::no_store(err(
        StatusCode::BAD_REQUEST,
        "search requires 1–128 characters without controls, a positive before_id and limit 1–50",
    ))
}

fn body<T: serde::de::DeserializeOwned>(epk: &Option<String>, raw: &[u8]) -> Option<T> {
    crypto::open_request(epk, raw).and_then(|data| serde_json::from_slice(&data).ok())
}

async fn group_search(
    group_id: i64,
    session: Option<String>,
    db: Database,
    epk: Option<String>,
    raw: bytes::Bytes,
) -> Result<Response, Rejection> {
    let _gate = crate::access_gate().read().await;
    let user = polls::actor(&db, session).await?;
    let group = polls::group_for_actor(&db, &user, group_id).await?;
    let Some(query) = body::<GroupQuery>(&epk, &raw) else {
        return Ok(invalid_query());
    };
    let Some(request) = SearchRequest::new(&query.query, query.before_id, query.limit) else {
        return Ok(invalid_query());
    };
    let page = db
        .group_message_search(group.id, group.org_id, request)
        .await
        .map_err(|e| warp::reject::custom(DatabaseBusy(e)))?;
    Ok(polls::no_store(crypto::seal_reply(
        &epk,
        &serde_json::json!(page),
    )))
}

async fn dm_search(
    peer: i64,
    session: Option<String>,
    db: Database,
    epk: Option<String>,
    raw: bytes::Bytes,
) -> Result<Response, Rejection> {
    let _gate = crate::access_gate().read().await;
    let user = polls::actor(&db, session).await?;
    let Some(query) = body::<DmSearchQuery>(&epk, &raw) else {
        return Ok(invalid_query());
    };
    if peer == user.id || (user.role != "root" && query.org.is_some() && query.org != user.org_id) {
        return Err(warp::reject::custom(Forbidden));
    }
    let org = dm_ctx(
        &db,
        &user,
        &DmQuery {
            with: peer,
            org: query.org,
        },
    )
    .await?;
    let Some(request) = SearchRequest::new(&query.query, query.before_id, query.limit) else {
        return Ok(invalid_query());
    };
    let page = db
        .dm_message_search(org, user.id, peer, request)
        .await
        .map_err(|e| warp::reject::custom(DatabaseBusy(e)))?;
    Ok(polls::no_store(crypto::seal_reply(
        &epk,
        &serde_json::json!(page),
    )))
}

pub(super) fn routes(
    db: Database,
) -> impl Filter<Extract = (Response,), Error = Rejection> + Clone {
    // POST is deliberately read-only and avoids logging terms with URLs.
    // Non-simple requests only; cap the raw encrypted or plaintext payload.
    let groups = warp::path!("chat-search" / "groups" / i64)
        .and(warp::post())
        .and(warp::header::exact("x-cortex-chat-search", "1"))
        .and(warp::cookie::optional::<String>(SESSION_COOKIE))
        .and(with_db(db.clone()))
        .and(epk_header())
        .and(warp::body::content_length_limit(8 * 1024))
        .and(warp::body::bytes())
        .and_then(group_search);
    let dms = warp::path!("chat-search" / "dms" / i64)
        .and(warp::post())
        .and(warp::header::exact("x-cortex-chat-search", "1"))
        .and(warp::cookie::optional::<String>(SESSION_COOKIE))
        .and(with_db(db))
        .and(epk_header())
        .and(warp::body::content_length_limit(8 * 1024))
        .and(warp::body::bytes())
        .and_then(dm_search);
    groups.or(dms).unify().boxed()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    struct Fixture {
        _file: tempfile::NamedTempFile,
        db: Database,
        org: i64,
        foreign: i64,
        owner: i64,
        author: i64,
        viewer: i64,
        outsider: i64,
        group: i64,
        hidden: i64,
    }

    async fn fixture() -> Fixture {
        let file = tempfile::NamedTempFile::new().unwrap();
        let db = Database::new(&format!("sqlite://{}", file.path().display()))
            .await
            .unwrap();
        let org = db.create_org("Team", "team", 1).await.unwrap().id;
        let foreign = db.create_org("Other", "other", 1).await.unwrap().id;
        let mut ids = Vec::new();
        for (name, role, org_id) in [
            ("owner", "root", None),
            ("author", "user", Some(org)),
            ("viewer", "user", Some(org)),
            ("outsider", "user", Some(org)),
            ("foreign", "user", Some(foreign)),
        ] {
            db.create_user_if_absent(name, name, "synthetic", role, org_id)
                .await
                .unwrap();
            let user = db.get_user_by_email(name).await.unwrap().unwrap();
            db.create_session(
                &format!("search-{name}"),
                user.id,
                super::super::now_secs() + 3600,
            )
            .await
            .unwrap();
            ids.push(user.id);
        }
        let group = db
            .create_group(org, "Visible", ids[1], 1, "group")
            .await
            .unwrap()
            .id;
        db.add_group_member(group, ids[2], "member").await.unwrap();
        let hidden = db
            .create_group(org, "Hidden", ids[3], 1, "group")
            .await
            .unwrap()
            .id;
        Fixture {
            _file: file,
            db,
            org,
            foreign,
            owner: ids[0],
            author: ids[1],
            viewer: ids[2],
            outsider: ids[3],
            group,
            hidden,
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
            .header("cookie", format!("authpad_session=search-{user}"))
            .header("x-cortex-chat-search", "1")
            .json(&payload)
            .reply(&api)
            .await
    }

    async fn search(db: &Database, path: &str, user: &str, payload: Value) -> Value {
        let response = post(db, path, user, payload).await;
        assert_eq!(response.status(), StatusCode::OK, "{path}");
        assert_eq!(response.headers()["cache-control"], "no-store");
        serde_json::from_slice(response.body()).unwrap()
    }

    #[tokio::test]
    async fn group_search_scans_older_windows_without_foreign_snippets_or_profiles() {
        let f = fixture().await;
        f.db.create_message(f.group, f.author, "Old ÄBC_% decision", 1)
            .await
            .unwrap();
        let old: i64 = sqlx::query_scalar("SELECT MAX(id) FROM message")
            .fetch_one(f.db.read_only())
            .await
            .unwrap();
        let mut tx = f.db.write().begin().await.unwrap();
        for n in 0..304 {
            sqlx::query("INSERT INTO message(group_id,org_id,user_id,body,created_at) VALUES (?1,?2,?3,?4,1)")
                .bind(f.group).bind(f.org).bind(f.author).bind(format!("nonmatch {n}"))
                .execute(&mut tx).await.unwrap();
        }
        sqlx::query("INSERT INTO message(group_id,org_id,user_id,body,created_at) VALUES (?1,?2,?3,'ÄBC_% mismatched tenant',1)")
            .bind(f.group).bind(f.foreign).bind(f.author).execute(&mut tx).await.unwrap();
        sqlx::query("INSERT INTO message(group_id,org_id,user_id,body,created_at) VALUES (?1,?2,?3,'ÄBC_% hidden group',1)")
            .bind(f.hidden).bind(f.org).bind(f.outsider).execute(&mut tx).await.unwrap();
        tx.commit().await.unwrap();

        let path = format!("/chat-search/groups/{}", f.group);
        for user in ["outsider", "foreign", "missing"] {
            let response = post(&f.db, &path, user, json!({"query":"äbc_%"})).await;
            assert!(matches!(
                response.status(),
                StatusCode::FORBIDDEN | StatusCode::UNAUTHORIZED
            ));
            assert!(!String::from_utf8_lossy(response.body()).contains("ÄBC_%"));
        }
        assert_eq!(
            post(
                &f.db,
                &format!("/chat-search/groups/{}", f.hidden),
                "viewer",
                json!({"query":"äbc_%"})
            )
            .await
            .status(),
            StatusCode::FORBIDDEN
        );
        let first = search(&f.db, &path, "viewer", json!({"query":"äbc_%"})).await;
        assert_eq!(first["results"], json!([]));
        assert_eq!(first["searched_messages"], 300);
        assert_eq!(first["has_more"], true);
        let cursor = first["next_before_id"].as_i64().unwrap();
        // Cursor may be deleted; newly arrived matches cannot enter an older page.
        f.db.create_message(f.group, f.author, "ÄBC_% newly arrived", 2)
            .await
            .unwrap();
        assert!(f.db.delete_message(cursor, f.author, false).await.unwrap());
        sqlx::query("UPDATE users SET org_id=?1,name='Foreign current name',email='foreign-current-email' WHERE id=?2")
            .bind(f.foreign).bind(f.author).execute(f.db.write()).await.unwrap();
        let second = search(
            &f.db,
            &path,
            "viewer",
            json!({"query":"äbc_%","before_id":cursor}),
        )
        .await;
        assert_eq!(second["has_more"], false);
        assert_eq!(second["next_before_id"], Value::Null);
        assert_eq!(second["results"].as_array().unwrap().len(), 1);
        let hit = &second["results"][0];
        assert_eq!(hit["id"], old);
        assert_eq!(hit["excerpt"], "Old ÄBC_% decision");
        assert_eq!(hit["author"], "Former member");
        assert!(hit.get("email").is_none());
        assert!(hit.get("body").is_none());
        assert!(!second.to_string().contains("Foreign current"));

        // A stale positive membership cache cannot grant another search.
        assert!(f.db.is_group_member(f.group, f.viewer).await.unwrap());
        sqlx::query("DELETE FROM group_member WHERE group_id=?1 AND user_id=?2")
            .bind(f.group)
            .bind(f.viewer)
            .execute(f.db.write())
            .await
            .unwrap();
        assert_eq!(
            post(&f.db, &path, "viewer", json!({"query":"äbc_%"}))
                .await
                .status(),
            StatusCode::FORBIDDEN
        );
    }

    #[tokio::test]
    async fn dm_search_never_selects_another_pair_or_org_and_revalidates_session() {
        let f = fixture().await;
        f.db.create_dm(f.org, f.author, f.viewer, "Needle first", 1)
            .await
            .unwrap();
        f.db.create_dm(f.org, f.viewer, f.author, "NEEDLE second", 2)
            .await
            .unwrap();
        f.db.create_dm(f.org, f.outsider, f.author, "Needle other pair", 3)
            .await
            .unwrap();
        sqlx::query("INSERT INTO dm(org_id,sender_id,recipient_id,body,created_at) VALUES (?1,?2,?3,'Needle other org',4)")
            .bind(f.foreign).bind(f.viewer).bind(f.author).execute(f.db.write()).await.unwrap();

        let path = format!("/chat-search/dms/{}", f.author);
        let first = search(&f.db, &path, "viewer", json!({"query":"needle","limit":1})).await;
        assert_eq!(first["results"][0]["excerpt"], "NEEDLE second");
        assert_eq!(first["has_more"], true);
        let cursor = first["next_before_id"].as_i64().unwrap();
        let older = search(
            &f.db,
            &path,
            "viewer",
            json!({"query":"needle","limit":1,"before_id":cursor}),
        )
        .await;
        assert_eq!(older["results"][0]["excerpt"], "Needle first");
        assert_eq!(older["has_more"], false);

        for (user, payload) in [
            ("viewer", json!({"query":"needle","org":f.foreign})),
            ("foreign", json!({"query":"needle"})),
            ("owner", json!({"query":"needle"})),
        ] {
            assert_eq!(
                post(&f.db, &path, user, payload).await.status(),
                StatusCode::FORBIDDEN
            );
        }
        assert_eq!(
            post(
                &f.db,
                &format!("/chat-search/dms/{}", f.viewer),
                "viewer",
                json!({"query":"needle"})
            )
            .await
            .status(),
            StatusCode::FORBIDDEN
        );
        let root_pair = search(&f.db, &path, "owner", json!({"query":"needle","org":f.org})).await;
        assert_eq!(root_pair["results"], json!([]));
        f.db.create_dm(f.org, f.owner, f.author, "Needle owner pair", 5)
            .await
            .unwrap();
        let own = search(&f.db, &path, "owner", json!({"query":"needle","org":f.org})).await;
        assert_eq!(own["results"].as_array().unwrap().len(), 1);
        assert_eq!(own["results"][0]["excerpt"], "Needle owner pair");
        assert!(f
            .db
            .get_session_user("search-viewer", super::super::now_secs())
            .await
            .unwrap()
            .is_some());
        sqlx::query("DELETE FROM session WHERE token_digest=?")
            .bind(crate::auth::session_token_digest("search-viewer"))
            .execute(f.db.write())
            .await
            .unwrap();
        assert_eq!(
            post(&f.db, &path, "viewer", json!({"query":"needle"}))
                .await
                .status(),
            StatusCode::UNAUTHORIZED
        );
    }

    #[tokio::test]
    async fn search_rejects_invalid_payloads_and_preserves_encrypted_transport() {
        use base64::{engine::general_purpose::STANDARD as B64, Engine};
        use p256::SecretKey;

        let f = fixture().await;
        let path = format!("/chat-search/groups/{}", f.group);
        for invalid in [
            json!({"query":""}),
            json!({"query":"x","before_id":0}),
            json!({"query":"x","limit":51}),
            json!({"query":"x","extra":true}),
            json!({"query":"a\nb"}),
            json!({"query":"x".repeat(129)}),
        ] {
            let response = post(&f.db, &path, "viewer", invalid).await;
            assert_eq!(response.status(), StatusCode::BAD_REQUEST);
            assert_eq!(response.headers()["cache-control"], "no-store");
        }
        let api = super::super::routes(f.db.clone(), Default::default(), Default::default(), None)
            .recover(crate::auth::handle_rejection);
        let no_header = warp::test::request()
            .method("POST")
            .path(&path)
            .header("cookie", "authpad_session=search-viewer")
            .json(&json!({"query":"secret"}))
            .reply(&api)
            .await;
        assert!(!no_header.status().is_success());
        let oversized = warp::test::request()
            .method("POST")
            .path(&path)
            .header("cookie", "authpad_session=search-viewer")
            .header("x-cortex-chat-search", "1")
            .json(&json!({"query":"x".repeat(9000)}))
            .reply(&api)
            .await;
        assert!(!oversized.status().is_success());

        f.db.create_message(f.group, f.author, "synthetic secret", 1)
            .await
            .unwrap();
        let client = SecretKey::random(&mut rand::thread_rng());
        let epk = B64.encode(client.public_key().to_sec1_bytes());
        let envelope = crypto::keys().seal(&epk, br#"{"query":"secret"}"#).unwrap();
        let response = warp::test::request()
            .method("POST")
            .path(&path)
            .header("cookie", "authpad_session=search-viewer")
            .header("x-cortex-chat-search", "1")
            .header("x-cortex-epk", &epk)
            .json(&envelope)
            .reply(&api)
            .await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()["cache-control"], "no-store");
        assert!(!String::from_utf8_lossy(response.body()).contains("synthetic secret"));
        let sealed: crypto::Envelope = serde_json::from_slice(response.body()).unwrap();
        let plaintext = crypto::keys().open(&epk, &sealed).unwrap();
        let result: Value = serde_json::from_slice(&plaintext).unwrap();
        assert_eq!(result["results"][0]["excerpt"], "synthetic secret");
    }
}
