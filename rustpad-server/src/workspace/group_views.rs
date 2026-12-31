//! Opt-in reports of viewing individual group messages. A report is not
//! delivery evidence, proof of reading, or a historical read-through marker.
//! Only an author can obtain the aggregate for their own message; no reader
//! identity, time, or device metadata crosses this API.

use super::{epk_header, err, polls::no_store, with_db};
use crate::{auth::{DatabaseBusy, Unauthorized, SESSION_COOKIE}, crypto, database::Database};
use serde::Deserialize;
use serde_json::json;
use sqlx::{Sqlite, Transaction};
use warp::{http::StatusCode, reply::Response, Filter, Rejection};

const MAX_IDS: usize = 32;
const GROUP_SCOPE: &str = "SELECT g.org_id FROM groups g JOIN users u ON u.id=?1
    WHERE g.id=?2 AND g.scope IN ('group','org') AND (u.role='root' OR
      (u.org_id=g.org_id AND (u.role='admin' OR (u.role='user' AND
        (g.scope='org' OR EXISTS(SELECT 1 FROM group_member gm WHERE gm.group_id=g.id AND gm.user_id=u.id))))))";
const RECORD: &str = "INSERT OR IGNORE INTO group_message_view(message_id,viewer_id)
    SELECT m.id,?1 FROM message m
    WHERE m.id=?2 AND m.group_id=?3 AND m.org_id=?4 AND m.user_id<>?1";
const COUNT: &str = "SELECT COUNT(*) FROM group_message_view v
    JOIN group_view_sharing s ON s.user_id=v.viewer_id
    JOIN users u ON u.id=v.viewer_id
    JOIN message m ON m.id=v.message_id
    JOIN groups g ON g.id=m.group_id AND g.org_id=m.org_id
    WHERE m.id=?1 AND m.group_id=?2 AND m.org_id=?3 AND g.scope IN ('group','org')
      AND u.org_id=g.org_id AND u.id<>m.user_id
      AND (u.role='admin' OR (u.role='user' AND (g.scope='org' OR EXISTS(
        SELECT 1 FROM group_member gm WHERE gm.group_id=g.id AND gm.user_id=u.id))))";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Preference { enabled: bool }

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Report { group_id: i64, message_ids: Vec<i64> }

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CountQuery { group_id: i64, message_id: i64 }

#[derive(sqlx::FromRow)]
struct Actor { id: i64, org_id: Option<i64>, role: String }

impl Actor {
    fn may_share(&self) -> bool {
        self.org_id.is_some() && matches!(self.role.as_str(), "user" | "admin")
    }
}

fn busy(error: sqlx::Error) -> Rejection { warp::reject::custom(DatabaseBusy(error.into())) }
fn bad() -> Response { no_store(err(StatusCode::BAD_REQUEST, "invalid viewed receipt request")) }
fn missing() -> Response { no_store(err(StatusCode::NOT_FOUND, "group or message not found")) }
fn disabled() -> Response { no_store(err(StatusCode::FORBIDDEN, "view sharing is not enabled for this account")) }

// Resolve the live cookie and check scope in the same transaction as the
// report/aggregate. Do not rely on cache or a previously loaded roster.
async fn actor(tx: &mut Transaction<'_, Sqlite>, session: Option<String>) -> Result<Actor, Rejection> {
    let token = session.ok_or_else(|| warp::reject::custom(Unauthorized))?;
    sqlx::query_as("SELECT u.id,u.org_id,u.role FROM session s JOIN users u ON u.id=s.user_id
        WHERE s.token_digest=?1 AND s.expires_at>CAST(strftime('%s','now') AS INTEGER)")
        .bind(crate::auth::session_token_digest(&token)).fetch_optional(&mut **tx).await
        .map_err(busy)?.ok_or_else(|| warp::reject::custom(Unauthorized))
}

async fn allowed_group(tx: &mut Transaction<'_, Sqlite>, actor: i64, group: i64) -> Result<Option<i64>, Rejection> {
    sqlx::query_scalar(GROUP_SCOPE).bind(actor).bind(group).fetch_optional(&mut **tx).await.map_err(busy)
}

async fn sharing(tx: &mut Transaction<'_, Sqlite>, user: &Actor) -> Result<bool, Rejection> {
    if !user.may_share() { return Ok(false); }
    sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM group_view_sharing WHERE user_id=?1)")
        .bind(user.id).fetch_one(&mut **tx).await.map_err(busy)
}

fn decode<T: serde::de::DeserializeOwned>(epk: &Option<String>, raw: &bytes::Bytes) -> Option<T> {
    crypto::open_request(epk, raw).and_then(|data| serde_json::from_slice(&data).ok())
}

async fn preference(session: Option<String>, db: Database, epk: Option<String>) -> Result<Response, Rejection> {
    let _gate=crate::access_gate().read().await;
    let mut tx=db.read_only().begin().await.map_err(busy)?;
    let user=actor(&mut tx,session).await?;
    let enabled=sharing(&mut tx,&user).await?;
    tx.rollback().await.map_err(busy)?;
    Ok(no_store(crypto::seal_reply(&epk,&json!({"enabled":enabled,"available":user.may_share()}))))
}

async fn set_preference(session: Option<String>, db: Database, epk: Option<String>, raw: bytes::Bytes) -> Result<Response, Rejection> {
    let Some(value)=decode::<Preference>(&epk,&raw) else { return Ok(bad()); };
    let _gate=crate::access_gate().read().await;
    let mut tx=db.write().begin().await.map_err(busy)?;
    let user=actor(&mut tx,session).await?;
    if value.enabled {
        if !user.may_share() { return Ok(disabled()); }
        sqlx::query("INSERT OR IGNORE INTO group_view_sharing(user_id) VALUES(?1)")
            .bind(user.id).execute(&mut tx).await.map_err(busy)?;
    } else {
        // Remove consent and its reports atomically via the foreign key.
        sqlx::query("DELETE FROM group_view_sharing WHERE user_id=?1")
            .bind(user.id).execute(&mut tx).await.map_err(busy)?;
    }
    tx.commit().await.map_err(busy)?;
    Ok(no_store(crypto::seal_reply(&epk,&json!({"enabled":value.enabled,"available":user.may_share()}))))
}

async fn report(session: Option<String>, db: Database, epk: Option<String>, raw: bytes::Bytes) -> Result<Response, Rejection> {
    let Some(mut value)=decode::<Report>(&epk,&raw) else { return Ok(bad()); };
    if value.group_id<=0 || value.message_ids.is_empty() || value.message_ids.len()>MAX_IDS || value.message_ids.iter().any(|&id| id<=0) { return Ok(bad()); }
    value.message_ids.sort_unstable(); value.message_ids.dedup();
    let _gate=crate::access_gate().read().await;
    let mut tx=db.write().begin().await.map_err(busy)?;
    let user=actor(&mut tx,session).await?;
    if !sharing(&mut tx,&user).await? { return Ok(disabled()); }
    let Some(org)=allowed_group(&mut tx,user.id,value.group_id).await? else { return Ok(missing()); };
    for id in value.message_ids {
        // IDs that no longer qualify are ignored as a whole, without giving
        // a caller per-message existence or acceptance information.
        sqlx::query(RECORD).bind(user.id).bind(id).bind(value.group_id).bind(org)
            .execute(&mut tx).await.map_err(busy)?;
    }
    tx.commit().await.map_err(busy)?;
    Ok(no_store(crypto::seal_reply(&epk,&json!({"ok":true}))))
}

async fn count(query: CountQuery, session: Option<String>, db: Database, epk: Option<String>) -> Result<Response, Rejection> {
    if query.group_id<=0 || query.message_id<=0 { return Ok(bad()); }
    let _gate=crate::access_gate().read().await;
    let mut tx=db.read_only().begin().await.map_err(busy)?;
    let user=actor(&mut tx,session).await?;
    let Some(org)=allowed_group(&mut tx,user.id,query.group_id).await? else { return Ok(missing()); };
    let own: bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM message WHERE id=?1 AND group_id=?2 AND org_id=?3 AND user_id=?4)")
        .bind(query.message_id).bind(query.group_id).bind(org).bind(user.id).fetch_one(&mut tx).await.map_err(busy)?;
    if !own { return Ok(missing()); }
    let reported: i64=sqlx::query_scalar(COUNT).bind(query.message_id).bind(query.group_id).bind(org)
        .fetch_one(&mut tx).await.map_err(busy)?;
    tx.rollback().await.map_err(busy)?;
    Ok(no_store(crypto::seal_reply(&epk,&json!({"message_id":query.message_id,"reported_viewers":reported}))))
}

pub(super) fn routes(db: Database) -> impl Filter<Extract=(Response,),Error=Rejection> + Clone {
    let cookie=warp::cookie::optional::<String>(SESSION_COOKIE);
    let prefs=warp::path!("chat" / "viewed-preference").and(warp::get())
        .and(cookie.clone()).and(with_db(db.clone())).and(epk_header()).and_then(preference);
    let set=warp::path!("chat" / "viewed-preference").and(warp::put())
        .and(warp::header::exact("x-cortex-viewed-action","1"))
        .and(cookie.clone()).and(with_db(db.clone())).and(epk_header())
        .and(warp::body::content_length_limit(8192)).and(warp::body::bytes()).and_then(set_preference);
    let write=warp::path!("chat" / "viewed").and(warp::post())
        .and(warp::header::exact("x-cortex-viewed-action","1"))
        .and(cookie.clone()).and(with_db(db.clone())).and(epk_header())
        .and(warp::body::content_length_limit(8192)).and(warp::body::bytes()).and_then(report);
    let read=warp::path!("chat" / "viewed").and(warp::get()).and(warp::query::<CountQuery>())
        .and(cookie).and(with_db(db)).and(epk_header()).and_then(count);
    prefs.or(set).unify().or(write).unify().or(read).unify().boxed()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    struct Fixture {
        _file: tempfile::NamedTempFile,
        db: Database,
        group: i64,
        owner: i64,
        viewer: i64,
        colleague: i64,
    }

    async fn fixture() -> Fixture {
        let file=tempfile::NamedTempFile::new().unwrap();
        let db=Database::new(&format!("sqlite://{}",file.path().display())).await.unwrap();
        let org=db.create_org("Fixture Team","fixture-team",1).await.unwrap().id;
        let mut ids=Vec::new();
        for (name,role,scope) in [("owner","user",Some(org)),("viewer","user",Some(org)),
            ("colleague","user",Some(org)),("other","user",Some(org)),("root","root",None)] {
            db.create_user_if_absent(name,name,"fixture",role,scope).await.unwrap();
            let id=db.get_user_by_email(name).await.unwrap().unwrap().id;
            db.create_session(&format!("view-fixture-{name}"),id,super::super::now_secs()+3600).await.unwrap();
            ids.push(id);
        }
        let group=db.create_group(org,"Fixture room",ids[0],1,"group").await.unwrap().id;
        db.add_group_member(group,ids[1],"member").await.unwrap();
        db.add_group_member(group,ids[2],"member").await.unwrap();
        Fixture{_file:file,db,group,owner:ids[0],viewer:ids[1],colleague:ids[2]}
    }

    async fn request(f: &Fixture, method: &str, path: &str, actor: &str, body: Option<Value>) -> warp::http::Response<bytes::Bytes> {
        let mut req=warp::test::request().method(method).path(path)
            .header("cookie",format!("authpad_session=view-fixture-{actor}"));
        if let Some(body)=body { req=req.header("x-cortex-viewed-action","1").json(&body); }
        req.reply(&routes(f.db.clone()).recover(crate::auth::handle_rejection)).await
    }
    fn data(response: warp::http::Response<bytes::Bytes>) -> Value {
        assert_eq!(response.status(),StatusCode::OK);
        assert_eq!(response.headers()["cache-control"],"no-store");
        serde_json::from_slice(response.body()).unwrap()
    }

    #[tokio::test]
    async fn group_views_are_optional_deduplicated_and_current() {
        let f=fixture().await;
        f.db.create_message(f.group,f.owner,"Fictional message",1).await.unwrap();
        let id:i64=sqlx::query_scalar("SELECT max(id) FROM message").fetch_one(f.db.read_only()).await.unwrap();
        let preference="/chat/viewed-preference";
        let view="/chat/viewed";
        let count=format!("{view}?group_id={}&message_id={id}",f.group);
        let report_body=|| json!({"group_id":f.group,"message_ids":[id]});
        assert_eq!(data(request(&f,"GET",preference,"viewer",None).await),json!({"enabled":false,"available":true}));
        assert_eq!(data(request(&f,"GET",preference,"root",None).await),json!({"enabled":false,"available":false}));
        assert_eq!(request(&f,"POST",view,"viewer",Some(report_body())).await.status(),StatusCode::FORBIDDEN);
        assert_eq!(data(request(&f,"GET",&count,"owner",None).await),json!({"message_id":id,"reported_viewers":0}));
        // Counts are not another room participant's message metadata.
        assert_eq!(request(&f,"GET",&count,"viewer",None).await.status(),StatusCode::NOT_FOUND);
        for person in ["viewer","colleague"] {
            assert_eq!(data(request(&f,"PUT",preference,person,Some(json!({"enabled":true}))).await)["enabled"],true);
            for _ in 0..2 { assert_eq!(data(request(&f,"POST",view,person,Some(report_body())).await),json!({"ok":true})); }
        }
        assert_eq!(data(request(&f,"GET",&count,"owner",None).await)["reported_viewers"],2);
        // Receipts describe the message identity, not a particular edited body.
        assert!(f.db.edit_message(id,f.owner,"Updated fictional message",2).await.unwrap());
        let edited=f.db.list_messages(f.group,10).await.unwrap().into_iter().find(|m|m.id==id).unwrap();
        assert_eq!(edited.body,"Updated fictional message");
        assert_eq!(edited.edited_at,Some(2));
        assert_eq!(data(request(&f,"GET",&count,"owner",None).await)["reported_viewers"],2);
        // Sending one's own message is not a view by another person.
        data(request(&f,"PUT",preference,"owner",Some(json!({"enabled":true}))).await);
        data(request(&f,"POST",view,"owner",Some(report_body())).await);
        assert_eq!(data(request(&f,"GET",&count,"owner",None).await)["reported_viewers"],2);
        // An ordinary nonmember cannot report for the room even after enabling.
        data(request(&f,"PUT",preference,"other",Some(json!({"enabled":true}))).await);
        assert_eq!(request(&f,"POST",view,"other",Some(report_body())).await.status(),StatusCode::NOT_FOUND);
        // Opting out removes past reports, re-enabling does not recreate them.
        data(request(&f,"PUT",preference,"viewer",Some(json!({"enabled":false}))).await);
        assert_eq!(data(request(&f,"GET",&count,"owner",None).await)["reported_viewers"],1);
        data(request(&f,"PUT",preference,"viewer",Some(json!({"enabled":true}))).await);
        assert_eq!(data(request(&f,"GET",&count,"owner",None).await)["reported_viewers"],1);
        // Leaving and rejoining do not resurrect former reports.
        f.db.remove_group_member(f.group,f.colleague).await.unwrap();
        assert_eq!(data(request(&f,"GET",&count,"owner",None).await)["reported_viewers"],0);
        f.db.add_group_member(f.group,f.colleague,"member").await.unwrap();
        assert_eq!(data(request(&f,"GET",&count,"owner",None).await)["reported_viewers"],0);
        // A newly reported view is removed when its message is deleted.
        data(request(&f,"POST",view,"viewer",Some(report_body())).await);
        let archive=f.db.export_snapshot().await.unwrap();
        assert!(!archive.contains_key("group_view_sharing") && !archive.contains_key("group_message_view"));
        f.db.delete_message(id,f.owner,false).await.unwrap();
        let retained:i64=sqlx::query_scalar("SELECT COUNT(*) FROM group_message_view").fetch_one(f.db.read_only()).await.unwrap();
        assert_eq!(retained,0);
        assert_eq!(request(&f,"GET",&count,"owner",None).await.status(),StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn portable_restore_resets_view_metadata() {
        let f=fixture().await;
        f.db.create_message(f.group,f.owner,"Fictional archive message",1).await.unwrap();
        let id:i64=sqlx::query_scalar("SELECT max(id) FROM message").fetch_one(f.db.read_only()).await.unwrap();
        data(request(&f,"PUT","/chat/viewed-preference","viewer",Some(json!({"enabled":true}))).await);
        data(request(&f,"POST","/chat/viewed","viewer",Some(json!({"group_id":f.group,"message_ids":[id]}))).await);
        let archive=f.db.export_snapshot().await.unwrap();
        // Restore in dependency order, exactly like the existing import route.
        let tables: Vec<(String, Vec<Value>)>=Database::MIGRATE_TABLES.iter()
            .map(|name|(name.to_string(),archive[*name].as_array().unwrap().clone())).collect();
        f.db.import_replace_all(&tables).await.unwrap();
        for table in ["group_view_sharing","group_message_view"] {
            let rows:i64=sqlx::query_scalar(&format!("SELECT COUNT(*) FROM {table}")).fetch_one(f.db.read_only()).await.unwrap();
            assert_eq!(rows,0);
        }
        let persisted: i64=sqlx::query_scalar("SELECT COUNT(*) FROM message WHERE id=?1").bind(id).fetch_one(f.db.read_only()).await.unwrap();
        assert_eq!(persisted,1);
    }
}
