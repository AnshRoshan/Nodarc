//! Explicit group pins. Read and authorize in the same SQLite snapshot; resolve
//! the actual current session after waiting for membership changes/restores.
use super::{chat_replies, epk_header, err, polls::no_store, with_db};
use crate::{
    auth::{DatabaseBusy, Unauthorized, SESSION_COOKIE},
    crypto,
    database::{valid_pin_rows, Database},
};
use serde_json::{json, Map, Value};
use sqlx::{Sqlite, Transaction};
use warp::{http::StatusCode, reply::Response, Filter, Rejection};

const TABLE: &str = "group_message_pin";
const CAP: i64 = 20;
const ACCESS: &str = "SELECT u.id,g.org_id,(u.role IN ('root','admin') OR g.created_by=u.id)
    FROM groups g JOIN session s ON s.token_digest=?1 JOIN users u ON u.id=s.user_id
    WHERE g.id=?2 AND g.scope IN ('group','org')
    AND s.expires_at>CAST(strftime('%s','now') AS INTEGER)
    AND (u.role='root' OR (u.org_id=g.org_id AND (u.role='admin'
        OR (u.role='user' AND (g.scope='org' OR EXISTS (
          SELECT 1 FROM group_member gm WHERE gm.group_id=g.id AND gm.user_id=u.id))))))";
const LIST: &str = "SELECT m.id,p.pinned_at,substr(m.body,1,161),
       CASE WHEN u.org_id=?2 OR u.role='root' THEN substr(u.name,1,80) ELSE 'Former member' END
    FROM group_message_pin p JOIN message m ON m.id=p.message_id AND m.group_id=p.group_id
    LEFT JOIN users u ON u.id=m.user_id
    WHERE p.group_id=?1 AND m.org_id=?2 ORDER BY p.pinned_at DESC,m.id DESC LIMIT 20";

fn busy(error: sqlx::Error) -> Rejection {
    warp::reject::custom(DatabaseBusy(error.into()))
}

fn missing() -> Response {
    no_store(err(StatusCode::NOT_FOUND, "group or message not found"))
}

// Do not use a cached actor or the old group membership cache.
async fn scope(
    tx: &mut Transaction<'_, Sqlite>,
    token: &str,
    group: i64,
) -> Result<Option<(i64, i64, bool)>, Rejection> {
    let live: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM session s JOIN users u ON u.id=s.user_id WHERE s.token_digest=? AND s.expires_at>CAST(strftime('%s','now') AS INTEGER))")
        .bind(crate::auth::session_token_digest(token)).fetch_one(&mut **tx).await.map_err(busy)?;
    if !live {
        return Err(warp::reject::custom(Unauthorized));
    }
    sqlx::query_as(ACCESS)
        .bind(crate::auth::session_token_digest(token))
        .bind(group)
        .fetch_optional(&mut **tx)
        .await
        .map_err(busy)
}

// The client must display plain text, not interpret links, markup or media.
// Replace controls, including bidi formatting controls, with spaces.
fn plain(text: &str, limit: usize) -> String {
    text.chars().take(limit).map(|c| {
        if c.is_control() || matches!(c, '\u{061c}' | '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}') {
            ' '
        } else {
            c
        }
    }).collect()
}

async fn list(group: i64, session: Option<String>, db: Database, epk: Option<String>)
    -> Result<Response, Rejection>
{
    let token = session.ok_or_else(|| warp::reject::custom(Unauthorized))?;
    let _gate = crate::access_gate().read().await;
    let mut tx = db.read_only().begin().await.map_err(busy)?;
    let Some((_, org, manages)) = scope(&mut tx, &token, group).await? else {
        return Ok(missing());
    };
    let rows: Vec<(i64, i64, String, String)> = sqlx::query_as(LIST)
        .bind(group).bind(org).fetch_all(&mut tx).await.map_err(busy)?;
    tx.rollback().await.map_err(busy)?;
    let pins: Vec<_> = rows.into_iter().map(|(message_id,pinned_at,body,name)| json!({
        "message_id":message_id,"pinned_at":pinned_at,"author":plain(&name,80),
        "excerpt":plain(&body,160),"truncated":body.chars().count()>160
    })).collect();
    Ok(no_store(crypto::seal_reply(&epk, &json!({"pins":pins,"can_manage":manages,"limit":CAP}))))
}

async fn change(group: i64, message: i64, pin: bool, session: Option<String>, db: Database, epk: Option<String>)
    -> Result<Response, Rejection>
{
    let token = session.ok_or_else(|| warp::reject::custom(Unauthorized))?;
    let _gate = crate::access_gate().read().await;
    let mut tx = db.write().begin().await.map_err(busy)?;
    let Some((actor, org, manager)) = scope(&mut tx, &token, group).await? else {
        return Ok(missing());
    };
    if !manager {
        return Ok(no_store(err(StatusCode::FORBIDDEN, "group manager required")));
    }
    let exists: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM message WHERE id=?1 AND group_id=?2 AND org_id=?3 AND id>0)")
        .bind(message).bind(group).bind(org).fetch_one(&mut tx).await.map_err(busy)?;
    if !exists {
        return Ok(missing());
    }
    let current: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM group_message_pin WHERE group_id=? AND message_id=?)")
        .bind(group).bind(message).fetch_one(&mut tx).await.map_err(busy)?;
    if current != pin {
        if pin {
            let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM group_message_pin WHERE group_id=?")
                .bind(group).fetch_one(&mut tx).await.map_err(busy)?;
            if count >= CAP {
                return Ok(no_store(err(StatusCode::CONFLICT, "group pin limit reached")));
            }
            sqlx::query("INSERT INTO group_message_pin(message_id,group_id,pinned_at) VALUES(?,?,CAST(strftime('%s','now') AS INTEGER))")
                .bind(message).bind(group).execute(&mut tx).await.map_err(busy)?;
        } else {
            sqlx::query("DELETE FROM group_message_pin WHERE message_id=? AND group_id=?")
                .bind(message).bind(group).execute(&mut tx).await.map_err(busy)?;
        }
        // No body, author name, email, notification or duplicate audit event.
        sqlx::query("INSERT INTO audit(org_id,user_id,action,detail,created_at) VALUES(?,?,?,?,CAST(strftime('%s','now') AS INTEGER))")
            .bind(org).bind(actor).bind(if pin { "group_message_pin" } else { "group_message_unpin" })
            .bind(format!("group:{group} message:{message}")).execute(&mut tx).await.map_err(busy)?;
    }
    tx.commit().await.map_err(busy)?;
    Ok(no_store(crypto::seal_reply(&epk,&json!({"message_id":message,"pinned":pin,"changed":current!=pin}))))
}

pub(super) fn routes(db: Database) -> impl Filter<Extract = (Response,), Error = Rejection> + Clone {
    let cookie = warp::cookie::optional::<String>(SESSION_COOKIE);
    let read = warp::path!("groups" / i64 / "pins").and(warp::get())
        .and(cookie.clone()).and(with_db(db.clone())).and(epk_header()).and_then(list);
    let write = warp::path!("groups" / i64 / "pins" / i64)
        .and(warp::put().map(|| true).or(warp::delete().map(|| false)).unify())
        .and(warp::header::exact("x-cortex-pin-action", "1"))
        .and(cookie).and(with_db(db)).and(epk_header()).and_then(change);
    read.or(write).unify().boxed()
}

pub(super) fn archive_version(tables: &Map<String, Value>) -> i64 {
    if tables.get(TABLE).and_then(Value::as_array).is_some_and(|pins| !pins.is_empty()) {
        4
    } else {
        chat_replies::archive_version(tables)
    }
}

pub(super) fn valid_archive_tables(manifest: &Value) -> bool {
    if !chat_replies::valid_archive_tables(manifest) {
        return false;
    }
    let v4 = manifest["cortex_export"].as_i64() == Some(4);
    match manifest["tables"].get(TABLE) {
        None => !v4,
        Some(rows) => rows.as_array().is_some_and(|rows|
            if v4 { valid_pin_rows(rows) } else { rows.is_empty() }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fixture {
        _file: tempfile::NamedTempFile,
        db: Database,
        org: i64,
        other_org: i64,
        owner: i64,
        member: i64,
        group: i64,
        other_group: i64,
        personal: i64,
    }

    async fn fixture() -> Fixture {
        let file = tempfile::NamedTempFile::new().unwrap();
        let db = Database::new(&format!("sqlite://{}",file.path().display())).await.unwrap();
        let org = db.create_org("Team","team",1).await.unwrap().id;
        let other_org = db.create_org("Other","other",1).await.unwrap().id;
        let mut ids = vec![];
        for (name,role,scope) in [
            ("owner","user",Some(org)), ("member","user",Some(org)),
            ("outsider","user",Some(org)), ("admin","admin",Some(org)),
            ("foreign","admin",Some(other_org)), ("root","root",None)
        ] {
            db.create_user_if_absent(name,name,"fixture",role,scope).await.unwrap();
            let id = db.get_user_by_email(name).await.unwrap().unwrap().id;
            db.create_session(&format!("pins-{name}"),id,super::super::now_secs()+3600).await.unwrap();
            ids.push(id);
        }
        let group = db.create_group(org,"shared",ids[0],1,"group").await.unwrap().id;
        let other_group = db.create_group(other_org,"other",ids[4],1,"group").await.unwrap().id;
        let personal = db.create_group(org,"personal",ids[0],1,"personal").await.unwrap().id;
        db.add_group_member(group,ids[1],"member").await.unwrap();
        Fixture { _file:file,db,org,other_org,owner:ids[0],member:ids[1],group,other_group,personal }
    }

    async fn message(f: &Fixture, group: i64, actor: i64, text: &str) -> i64 {
        f.db.create_message(group,actor,text,1).await.unwrap();
        sqlx::query_scalar("SELECT max(id) FROM message").fetch_one(f.db.read_only()).await.unwrap()
    }

    async fn request(f:&Fixture, group:i64, message:Option<i64>, method:&str, actor:&str, marker:bool)
        -> warp::http::Response<bytes::Bytes>
    {
        let path = format!("/groups/{group}/pins{}",message.map(|id| format!("/{id}")).unwrap_or_default());
        let mut req = warp::test::request().method(method).path(&path)
            .header("cookie",format!("authpad_session=pins-{actor}"));
        if marker { req = req.header("x-cortex-pin-action","1"); }
        req.reply(&routes(f.db.clone()).recover(crate::auth::handle_rejection)).await
    }

    fn data(res:warp::http::Response<bytes::Bytes>) -> Value {
        assert_eq!(res.status(),StatusCode::OK,"{:?}",res.body());
        assert_eq!(&res.headers()["cache-control"],"no-store");
        serde_json::from_slice(res.body()).unwrap()
    }

    #[tokio::test]
    async fn scoped_manager_changes_are_explicit_idempotent_and_current() {
        let f=fixture().await;
        let msg=message(&f,f.group,f.member,"hello").await;
        let foreign_msg=message(&f,f.other_group,f.owner,"other").await;
        assert_ne!(request(&f,f.group,Some(msg),"PUT","owner",false).await.status(),StatusCode::OK);
        for actor in ["foreign","outsider"] {
            let hidden=request(&f,f.group,None,"GET",actor,false).await;
            let absent=request(&f,999999,None,"GET",actor,false).await;
            assert_eq!(hidden.status(),StatusCode::NOT_FOUND);
            assert_eq!((hidden.status(),hidden.body()),(absent.status(),absent.body()));
        }
        assert_eq!(request(&f,f.personal,None,"GET","root",false).await.status(),StatusCode::NOT_FOUND);
        assert_eq!(request(&f,f.group,None,"GET","missing",false).await.status(),StatusCode::UNAUTHORIZED);
        assert_eq!(request(&f,f.group,Some(msg),"PUT","member",true).await.status(),StatusCode::FORBIDDEN);
        assert_eq!(request(&f,f.group,Some(foreign_msg),"PUT","root",true).await.status(),StatusCode::NOT_FOUND);
        assert_eq!(data(request(&f,f.group,Some(msg),"PUT","owner",true).await)["changed"],true);
        assert_eq!(data(request(&f,f.group,Some(msg),"PUT","admin",true).await)["changed"],false);
        let list=data(request(&f,f.group,None,"GET","member",false).await);
        assert_eq!(list["can_manage"],false);
        assert_eq!(list["pins"][0]["message_id"],msg);
        assert_eq!(list["pins"][0]["excerpt"],"hello");
        assert_eq!(list["pins"][0]["author"],"member");
        assert_eq!(list["pins"][0].as_object().unwrap().len(),5);
        // Content is read from the current row and not cached on the pin.
        sqlx::query("UPDATE message SET body=? WHERE id=?")
            .bind(format!("a\n{}", "界".repeat(200))).bind(msg).execute(f.db.write()).await.unwrap();
        f.db.admin_update_user(f.member,None,None,None,Some(Some(f.other_org)),None).await.unwrap();
        let list=data(request(&f,f.group,None,"GET","owner",false).await);
        assert_eq!(list["pins"][0]["author"],"Former member");
        assert_eq!(list["pins"][0]["excerpt"].as_str().unwrap().chars().count(),160);
        assert!(list["pins"][0]["excerpt"].as_str().unwrap().starts_with("a "));
        assert_eq!(list["pins"][0]["truncated"],true);
        assert_ne!(request(&f,f.group,None,"GET","member",false).await.status(),StatusCode::OK);
        assert_eq!(data(request(&f,f.group,Some(msg),"DELETE","root",true).await)["changed"],true);
        assert_eq!(data(request(&f,f.group,Some(msg),"DELETE","owner",true).await)["changed"],false);
        let events:i64=sqlx::query_scalar("SELECT COUNT(*) FROM audit WHERE action IN ('group_message_pin','group_message_unpin')")
            .fetch_one(f.db.read_only()).await.unwrap();
        assert_eq!(events,2);
    }

    #[tokio::test]
    async fn final_slot_is_bounded_retries_are_safe_and_message_deletion_cascades() {
        let f=fixture().await;
        let mut ids=Vec::new();
        for _ in 0..21 { ids.push(message(&f,f.group,f.owner,"x").await); }
        for &id in &ids[..19] {
            assert_eq!(request(&f,f.group,Some(id),"PUT","owner",true).await.status(),StatusCode::OK);
        }
        let (a,b)=tokio::join!(
            request(&f,f.group,Some(ids[19]),"PUT","owner",true),
            request(&f,f.group,Some(ids[20]),"PUT","admin",true)
        );
        let mut codes=[a.status().as_u16(), b.status().as_u16()];
        codes.sort_unstable();
        assert_eq!(codes,[200,409]);
        assert_eq!(data(request(&f,f.group,Some(ids[0]),"PUT","owner",true).await)["changed"],false);
        assert_eq!(data(request(&f,f.group,None,"GET","member",false).await)["pins"].as_array().unwrap().len(),20);
        sqlx::query("DELETE FROM message WHERE id=?").bind(ids[0]).execute(f.db.write()).await.unwrap();
        assert_eq!(f.db.table_rows(TABLE).await.unwrap(),19);
        let org_group=f.db.create_group(f.org,"org",f.owner,1,"org").await.unwrap().id;
        let org_msg=message(&f,org_group,f.member,"org message").await;
        assert_eq!(data(request(&f,org_group,Some(org_msg),"PUT","admin",true).await)["pinned"],true);
        assert_eq!(data(request(&f,org_group,None,"GET","outsider",false).await)["can_manage"],false);
        sqlx::query("UPDATE groups SET scope='personal' WHERE id=?").bind(org_group).execute(f.db.write()).await.unwrap();
        assert_eq!(f.db.table_rows(TABLE).await.unwrap(),19);
    }

    #[tokio::test]
    async fn malformed_archives_or_failed_audits_never_partially_change_pins() {
        let f=fixture().await;
        let msg=message(&f,f.group,f.owner,"test").await;
        sqlx::query("CREATE TRIGGER pin_fixture BEFORE INSERT ON audit WHEN NEW.action='group_message_pin' BEGIN SELECT RAISE(ABORT,'fixture'); END")
            .execute(f.db.write()).await.unwrap();
        assert_eq!(request(&f,f.group,Some(msg),"PUT","owner",true).await.status(),StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(f.db.table_rows(TABLE).await.unwrap(),0);
        sqlx::query("DROP TRIGGER pin_fixture").execute(f.db.write()).await.unwrap();
        data(request(&f,f.group,Some(msg),"PUT","owner",true).await);
        let snapshot=f.db.export_snapshot().await.unwrap();
        assert_eq!(archive_version(&snapshot),4);
        assert_eq!(f.db.export_org_snapshot(f.other_org).await.unwrap()[TABLE],json!([]));
        assert_eq!(f.db.export_org_snapshot(f.org).await.unwrap()[TABLE],snapshot[TABLE]);
        let mut manifest=json!({"cortex_export":4,"tables":snapshot});
        assert!(valid_archive_tables(&manifest));
        manifest["cortex_export"]=json!(3);
        assert!(!valid_archive_tables(&manifest));
        manifest["cortex_export"]=json!(4);
        manifest["tables"][TABLE][0]["pinned_at"]=json!("1");
        assert!(!valid_archive_tables(&manifest));
        let rows:Vec<(String,Vec<Value>)>=Database::MIGRATE_TABLES.iter()
            .map(|n|(n.to_string(),snapshot[*n].as_array().unwrap().clone())).collect();
        let mut bad=rows.clone();
        bad.iter_mut().find(|(name,_)|name==TABLE).unwrap().1[0]["group_id"]=json!(f.other_group);
        assert!(f.db.import_replace_all(&bad).await.is_err());
        assert_eq!(data(request(&f,f.group,None,"GET","owner",false).await)["pins"][0]["message_id"],msg);
        f.db.import_replace_all(&rows).await.unwrap();
        assert_eq!(f.db.export_snapshot().await.unwrap()[TABLE],snapshot[TABLE]);
        assert!(valid_archive_tables(&json!({"cortex_export":1,"tables":{}})));
    }
}
