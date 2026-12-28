//! Human conversation history. Read-only and separately paginated from the
//! live recent-message/typing APIs, with the same encrypted reply envelope.

use super::{dm_ctx, epk_header, err, polls, with_db, DmQuery};
use crate::{
    auth::{DatabaseBusy, Forbidden, SESSION_COOKIE},
    crypto,
    database::{Database, HistoryRequest},
};
use serde::Deserialize;
use warp::{http::StatusCode, reply::Response, Filter, Rejection};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct GroupPageQuery {
    before_id: Option<i64>,
    limit: Option<i64>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DmPageQuery {
    before_id: Option<i64>,
    limit: Option<i64>,
    org: Option<i64>,
}

fn invalid_page() -> Response {
    polls::no_store(err(
        StatusCode::BAD_REQUEST,
        "before_id must be positive and limit must be between 1 and 100",
    ))
}

async fn group_page(
    group_id: i64,
    query: GroupPageQuery,
    session: Option<String>,
    db: Database,
    epk: Option<String>,
    bounded: Option<String>,
) -> Result<Response, Rejection> {
    // Membership and session must remain valid until the local read finishes.
    let _gate = crate::access_gate().read().await;
    let user = polls::actor(&db, session).await?;
    let group = polls::group_for_actor(&db, &user, group_id).await?;
    let Some(request) = HistoryRequest::new(query.before_id, query.limit) else {
        return Ok(invalid_page());
    };
    let page = db
        .group_history(group.id, group.org_id, user.id, request.with_bounded_reactions(bounded.as_deref()==Some("1")))
        .await
        .map_err(|e| warp::reject::custom(DatabaseBusy(e)))?;
    Ok(polls::no_store(crypto::seal_reply(
        &epk,
        &serde_json::json!(page),
    )))
}

async fn dm_page(
    peer: i64,
    query: DmPageQuery,
    session: Option<String>,
    db: Database,
    epk: Option<String>,
    bounded: Option<String>,
) -> Result<Response, Rejection> {
    let _gate = crate::access_gate().read().await;
    let user = polls::actor(&db, session).await?;
    if peer == user.id || (user.role != "root" && query.org.is_some() && query.org != user.org_id) {
        return Err(warp::reject::custom(Forbidden));
    }
    // The existing DM rule checks the actual peer assignment and requires a
    // specific org for root. Even root only reads its own part of this pair.
    let org = dm_ctx(
        &db,
        &user,
        &DmQuery {
            with: peer,
            org: query.org,
        },
    )
    .await?;
    let Some(request) = HistoryRequest::new(query.before_id, query.limit) else {
        return Ok(invalid_page());
    };
    let page = db
        .dm_history(org, user.id, peer, request.with_bounded_reactions(bounded.as_deref()==Some("1")))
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
    let groups = warp::path!("chat-history" / "groups" / i64)
        .and(warp::get())
        .and(warp::query::<GroupPageQuery>())
        .and(warp::cookie::optional::<String>(SESSION_COOKIE))
        .and(with_db(db.clone()))
        .and(epk_header())
        .and(warp::header::optional::<String>("x-cortex-reaction-pages"))
        .and_then(group_page);
    let dms = warp::path!("chat-history" / "dms" / i64)
        .and(warp::get())
        .and(warp::query::<DmPageQuery>())
        .and(warp::cookie::optional::<String>(SESSION_COOKIE))
        .and(with_db(db))
        .and(epk_header())
        .and(warp::header::optional::<String>("x-cortex-reaction-pages"))
        .and_then(dm_page);
    groups.or(dms).unify().boxed()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    struct Fixture {
        _file: tempfile::NamedTempFile,
        db: Database,
        org: i64,
        foreign_org: i64,
        owner: i64,
        creator: i64,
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
        let foreign_org = db.create_org("Other", "other", 1).await.unwrap().id;
        let mut ids = Vec::new();
        for (name, role, org_id) in [
            ("owner", "root", None),
            ("creator", "user", Some(org)),
            ("viewer", "user", Some(org)),
            ("outsider", "user", Some(org)),
            ("foreign", "user", Some(foreign_org)),
        ] {
            db.create_user_if_absent(name, name, "fixture", role, org_id)
                .await
                .unwrap();
            let actor = db.get_user_by_email(name).await.unwrap().unwrap();
            db.create_session(
                &format!("history-{name}"),
                actor.id,
                super::super::now_secs() + 3600,
            )
            .await
            .unwrap();
            ids.push(actor.id);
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
            foreign_org,
            owner: ids[0],
            creator: ids[1],
            viewer: ids[2],
            outsider: ids[3],
            group,
            hidden,
        }
    }

    async fn get(db: &Database, path: &str, user: &str) -> warp::http::Response<bytes::Bytes> {
        let api = super::super::routes(db.clone(), Default::default(), Default::default(), None)
            .recover(crate::auth::handle_rejection);
        warp::test::request()
            .method("GET")
            .path(path)
            .header("cookie", format!("authpad_session=history-{user}"))
            .reply(&api)
            .await
    }

    async fn page(db: &Database, path: &str, user: &str) -> Value {
        let response = get(db, path, user).await;
        assert_eq!(response.status(), StatusCode::OK, "{path}");
        assert_eq!(response.headers()["cache-control"], "no-store");
        serde_json::from_slice(response.body()).unwrap()
    }

    fn ids(page: &Value) -> Vec<i64> {
        page["messages"]
            .as_array()
            .unwrap()
            .iter()
            .map(|m| m["id"].as_i64().unwrap())
            .collect()
    }

    #[tokio::test]
    async fn chat_history_group_pages_are_stable_private_and_preserve_poll_metadata() {
        let f = fixture().await;
        let poll_id =
            f.db.create_group_poll(f.group, f.creator, "Choose", &["A".into(), "B".into()], 1)
                .await
                .unwrap();
        assert!(f
            .db
            .vote_group_poll(f.group, poll_id, f.viewer, 2)
            .await
            .unwrap());
        let group_context = f.db.reaction_context("ws", poll_id).await.unwrap().unwrap();
        assert_eq!(
            f.db.toggle_reaction("ws", poll_id, f.viewer, "👍", group_context).await.unwrap(),
            crate::database::ReactionToggle::Changed,
        );
        // Insert a DM with an overlapping ID and a different reaction.
        f.db.create_dm(f.org, f.creator, f.viewer, "separate dm", 1)
            .await
            .unwrap();
        let dm_context = f.db.reaction_context("dm", poll_id).await.unwrap().unwrap();
        assert_eq!(
            f.db.toggle_reaction("dm", poll_id, f.viewer, "❌", dm_context).await.unwrap(),
            crate::database::ReactionToggle::Changed,
        );

        let mut tx = f.db.write().begin().await.unwrap();
        let mut expected = vec![poll_id];
        for n in 0..305 {
            let id=sqlx::query("INSERT INTO message(group_id,org_id,user_id,body,created_at) VALUES (?1,?2,?3,?4,1)")
                .bind(f.group).bind(f.org).bind(f.creator).bind(format!("message {n}"))
                .execute(&mut tx).await.unwrap().last_insert_rowid();
            expected.push(id);
            if n % 40 == 0 {
                sqlx::query("INSERT INTO message(group_id,org_id,user_id,body,created_at) VALUES (?1,?2,?3,'hidden',1)")
                    .bind(f.hidden).bind(f.org).bind(f.outsider).execute(&mut tx).await.unwrap();
            }
        }
        // Malformed legacy row with an inconsistent tenant must not surface.
        sqlx::query("INSERT INTO message(group_id,org_id,user_id,body,created_at) VALUES (?1,?2,?3,'mismatched tenant',1)")
            .bind(f.group).bind(f.foreign_org).bind(f.creator).execute(&mut tx).await.unwrap();
        tx.commit().await.unwrap();

        let base = format!("/chat-history/groups/{}", f.group);
        for user in ["outsider", "foreign", "missing"] {
            let status = get(&f.db, &base, user).await.status();
            assert!(status == StatusCode::FORBIDDEN || status == StatusCode::UNAUTHORIZED);
        }
        for query in ["?limit=101", "?limit=0", "?before_id=0", "?before_id=-1"] {
            assert_eq!(
                get(&f.db, &format!("{base}{query}"), "viewer")
                    .await
                    .status(),
                StatusCode::BAD_REQUEST
            );
        }
        assert_eq!(ids(&page(&f.db, &base, "viewer").await).len(), 50);
        let first = page(&f.db, &format!("{base}?limit=100"), "viewer").await;
        let first_ids = ids(&first);
        assert_eq!(first_ids, expected[expected.len() - 100..]);
        assert_eq!(first["has_more"], true);
        let cursor = first["next_before_id"].as_i64().unwrap();
        assert_eq!(Some(cursor), first_ids.first().copied());

        // New messages and deleting the boundary row must not shift older pages.
        f.db.create_message(f.group, f.creator, "arrived later", 2)
            .await
            .unwrap();
        assert!(f.db.delete_message(cursor, f.creator, false).await.unwrap());
        let mut before = cursor;
        let mut seen = first_ids;
        loop {
            let next = page(
                &f.db,
                &format!("{base}?limit=100&before_id={before}"),
                "viewer",
            )
            .await;
            let next_ids = ids(&next);
            assert!(next_ids.iter().all(|id| *id < before));
            assert!(next_ids.windows(2).all(|ids| ids[0] < ids[1]));
            if let Some(poll) = next["messages"]
                .as_array()
                .unwrap()
                .iter()
                .find(|m| m["id"] == poll_id)
            {
                assert_eq!(
                    poll["poll"],
                    serde_json::json!({
                        "my_choice":2,"options":[{"position":1,"label":"A","votes":0},{"position":2,"label":"B","votes":1}]
                    })
                );
                assert_eq!(
                    poll["reactions"],
                    serde_json::json!([{"emoji":"👍","count":1,"mine":true}])
                );
            }
            seen.extend(next_ids);
            if next["has_more"] == false {
                assert!(next["next_before_id"].is_null());
                break;
            }
            before = next["next_before_id"].as_i64().unwrap();
        }
        seen.sort_unstable();
        assert_eq!(seen, expected);

        // Historical author moved organizations. Keep text, not the new
        // profile. Membership cache alone cannot authorize an old viewer.
        sqlx::query("UPDATE users SET org_id=?1,email='foreign-private-profile' WHERE id=?2")
            .bind(f.foreign_org)
            .bind(f.creator)
            .execute(f.db.write())
            .await
            .unwrap();
        let old = page(
            &f.db,
            &format!("{base}?limit=1&before_id={}", poll_id + 1),
            "viewer",
        )
        .await;
        let message = &old["messages"][0];
        assert_eq!(message["body"], "Choose");
        assert_eq!(message["author"], "Former member");
        assert_eq!(message["email"], "");
        assert!(f.db.is_group_member(f.group, f.viewer).await.unwrap());
        sqlx::query("DELETE FROM group_member WHERE group_id=?1 AND user_id=?2")
            .bind(f.group)
            .bind(f.viewer)
            .execute(f.db.write())
            .await
            .unwrap();
        assert_eq!(
            get(&f.db, &base, "viewer").await.status(),
            StatusCode::FORBIDDEN
        );
    }

    #[tokio::test]
    async fn chat_history_dm_pages_are_bounded_to_the_actor_peer_and_org() {
        let f = fixture().await;
        let mut tx = f.db.write().begin().await.unwrap();
        let mut expected = Vec::new();
        for n in 0..304 {
            let (sender, recipient) = if n % 2 == 0 {
                (f.viewer, f.creator)
            } else {
                (f.creator, f.viewer)
            };
            let id=sqlx::query("INSERT INTO dm(org_id,sender_id,recipient_id,body,created_at) VALUES (?1,?2,?3,?4,1)")
                .bind(f.org).bind(sender).bind(recipient).bind(format!("pair {n}"))
                .execute(&mut tx).await.unwrap().last_insert_rowid();
            expected.push(id);
            if n % 40 == 0 {
                sqlx::query("INSERT INTO dm(org_id,sender_id,recipient_id,body,created_at) VALUES (?1,?2,?3,'other pair',1)")
                    .bind(f.org).bind(f.outsider).bind(f.creator).execute(&mut tx).await.unwrap();
            }
        }
        sqlx::query("INSERT INTO dm(org_id,sender_id,recipient_id,body,created_at) VALUES (?1,?2,?3,'other org',1)")
            .bind(f.foreign_org).bind(f.viewer).bind(f.creator).execute(&mut tx).await.unwrap();
        tx.commit().await.unwrap();

        let base = format!("/chat-history/dms/{}", f.creator);
        let mut next = page(&f.db, &format!("{base}?limit=100"), "viewer").await;
        let mut returned = Vec::new();
        loop {
            let current = ids(&next);
            assert!(current.windows(2).all(|ids| ids[0] < ids[1]));
            assert!(current.len() <= 100);
            returned.extend(current);
            if next["has_more"] == false {
                break;
            }
            let cursor = next["next_before_id"].as_i64().unwrap();
            next = page(
                &f.db,
                &format!("{base}?limit=100&before_id={cursor}"),
                "viewer",
            )
            .await;
        }
        returned.sort_unstable();
        assert_eq!(returned, expected);
        assert_eq!(
            get(&f.db, &format!("{base}?org={}", f.foreign_org), "viewer")
                .await
                .status(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            get(&f.db, &base, "foreign").await.status(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            get(&f.db, &base, "owner").await.status(),
            StatusCode::FORBIDDEN
        );
        // Root cannot retrieve other users' conversation by selecting the org.
        let root_path = format!("{base}?org={}", f.org);
        assert!(ids(&page(&f.db, &root_path, "owner").await).is_empty());
        f.db.create_dm(f.org, f.owner, f.creator, "owner participated", 1)
            .await
            .unwrap();
        assert_eq!(
            page(&f.db, &root_path, "owner").await["messages"][0]["body"],
            "owner participated"
        );
        assert_eq!(
            get(&f.db, &format!("/chat-history/dms/{}", f.viewer), "viewer")
                .await
                .status(),
            StatusCode::FORBIDDEN
        );
        // Warm session cache, then revoke the actual session row.
        assert!(f
            .db
            .get_session_user("history-viewer", super::super::now_secs())
            .await
            .unwrap()
            .is_some());
        sqlx::query("DELETE FROM session WHERE token_digest=?")
            .bind(crate::auth::session_token_digest("history-viewer"))
            .execute(f.db.write())
            .await
            .unwrap();
        assert_eq!(
            get(&f.db, &base, "viewer").await.status(),
            StatusCode::UNAUTHORIZED
        );
    }
}
