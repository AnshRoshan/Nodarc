//! Group invitations carry no bearer token. Every action, including inbox
//! reads, is bound to a current session and is never sent in a URL.
use crate::{auth::SESSION_COOKIE,database::{Database,group_invitations::{Action,Outcome}}};
use serde_json::{json,Value};
use warp::{http::StatusCode,reply::Response,Filter,Rejection,Reply};

fn response(status: StatusCode, body: Value) -> Response {
    let mut r=warp::reply::with_status(warp::reply::json(&body),status).into_response();
    r.headers_mut().insert("cache-control",warp::http::HeaderValue::from_static("no-store")); r
}
async fn handle(marker: Option<String>,cookie: Option<String>,db: Database,body: bytes::Bytes)->Result<Response,Rejection>{
    if marker.as_deref()!=Some("1") { return Ok(response(StatusCode::FORBIDDEN,json!({"error":"forbidden"}))); }
    let Some(cookie)=cookie else {return Ok(response(StatusCode::UNAUTHORIZED,json!({"error":"unauthorized"})));};
    let Ok(action)=serde_json::from_slice::<Action>(&body) else {return Ok(response(StatusCode::BAD_REQUEST,json!({"error":"invalid group invitation action"})));};
    // Mutations cannot race current live workspace admission. Standalone
    // route never sends a notification, email, invite link or session cookie.
    let read = action.is_read();
    let _read = if read { Some(crate::access_gate().read().await) } else { None };
    let _write = if read { None } else { Some(crate::access_gate().write().await) };
    Ok(match db.group_invitation(&cookie,action).await {
        Ok(Outcome::Ok(v))=>response(StatusCode::OK,v),
        Ok(Outcome::Created(v))=>response(StatusCode::CREATED,v),
        Ok(Outcome::Unauthorized)=>response(StatusCode::UNAUTHORIZED,json!({"error":"unauthorized"})),
        Ok(Outcome::Missing)=>response(StatusCode::NOT_FOUND,json!({"error":"invitation unavailable"})),
        Ok(Outcome::Unavailable)=>response(StatusCode::CONFLICT,json!({"error":"cannot issue invitation"})),
        Err(_)=>response(StatusCode::SERVICE_UNAVAILABLE,json!({"error":"check current invitations before retrying"})),
    })
}
pub(crate) fn routes(db: Database)->impl Filter<Extract=(Response,),Error=Rejection>+Clone {
    warp::path!("group-invitations").and(warp::post())
    .and(warp::header::optional::<String>("x-cortex-membership-action"))
    .and(warp::cookie::optional::<String>(SESSION_COOKIE))
    .and(warp::any().map(move||db.clone()))
    .and(warp::body::content_length_limit(4096)).and(warp::body::bytes()).and_then(handle).boxed()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::database::Database;

    struct Fixture { _tmp:tempfile::NamedTempFile, db:Database, group:i64, guest:i64, other:i64, manager:i64, org:i64 }
    async fn setup() -> Fixture {
        let file=tempfile::NamedTempFile::new().unwrap();
        let db=Database::new(&format!("sqlite://{}",file.path().display())).await.unwrap();
        let org=db.create_org("Example","example",1).await.unwrap().id;
        let foreign=db.create_org("Other","other",1).await.unwrap().id;
        let mut ids=Vec::new();
        for (name,role,tenant) in [("owner","user",org),("guest","user",org),("other","user",org),("admin","admin",org),("foreign","admin",foreign)] {
            db.create_user_if_absent(name,name,"fixture-hash",role,Some(tenant)).await.unwrap();
            let id=db.get_user_by_email(name).await.unwrap().unwrap().id;
            db.create_session(&format!("gi-{name}"),id,i64::MAX/2).await.unwrap();
            ids.push(id);
        }
        let group=db.create_group(org,"Shared room",ids[0],1,"group").await.unwrap().id;
        Fixture{_tmp:file,db,group,guest:ids[1],other:ids[2],manager:ids[0],org}
    }
    async fn do_it(db:&Database,who:&str,body:Value)->(StatusCode,Value) {
        let res=warp::test::request().method("POST").path("/group-invitations")
            .header("cookie",format!("authpad_session=gi-{who}")).header("x-cortex-membership-action","1")
            .json(&body).reply(&routes(db.clone())).await;
        assert_eq!(res.headers()["cache-control"],"no-store");
        assert!(res.headers().get("set-cookie").is_none());
        (res.status(),serde_json::from_slice(res.body()).unwrap())
    }
    async fn issue(f:&Fixture,who:&str)->String {
        let (status,body)=do_it(&f.db,who,json!({"action":"issue","group_id":f.group,"recipient_id":f.guest})).await;
        assert_eq!(status,StatusCode::CREATED); body["id"].as_str().unwrap().to_owned()
    }
    #[tokio::test]
    async fn opening_is_not_joining_and_only_the_bound_session_can_accept_once() {
        let f=setup().await;
        let id=issue(&f,"owner").await;
        assert!(!f.db.is_group_member(f.group,f.guest).await.unwrap());
        let (_,inbox)=do_it(&f.db,"guest",json!({"action":"inbox"})).await;
        let row=inbox["invitations"][0].as_object().unwrap();
        assert_eq!(row.len(),4);
        assert_eq!(row["id"],id); assert_eq!(row["group_name"],"Shared room");
        for who in ["owner","other","admin","foreign"] {
            assert_eq!(do_it(&f.db,who,json!({"action":"inbox"})).await.1,json!({"invitations":[]}));
            assert_eq!(do_it(&f.db,who,json!({"action":"accept","id":id})).await.0,StatusCode::NOT_FOUND);
        }
        assert!(!f.db.is_group_member(f.group,f.guest).await.unwrap());
        let (a,b)=tokio::join!(do_it(&f.db,"guest",json!({"action":"accept","id":id})),do_it(&f.db,"guest",json!({"action":"accept","id":id})));
        assert!((a.0==StatusCode::OK&&b.0==StatusCode::NOT_FOUND)||(a.0==StatusCode::NOT_FOUND&&b.0==StatusCode::OK));
        assert!(f.db.is_group_member(f.group,f.guest).await.unwrap());
        let role:String=sqlx::query_scalar("SELECT role FROM group_member WHERE group_id=? AND user_id=?")
            .bind(f.group).bind(f.guest).fetch_one(f.db.read_only()).await.unwrap();
        assert_eq!(role,"member");
        assert_eq!(do_it(&f.db,"guest",json!({"action":"inbox"})).await.1,json!({"invitations":[]}));
    }
    #[tokio::test]
    async fn manager_scope_decline_revoke_and_authority_changes() {
        let f=setup().await;
        for who in ["other","foreign"] {
            let hidden=do_it(&f.db,who,json!({"action":"outbox","group_id":f.group})).await;
            let absent=do_it(&f.db,who,json!({"action":"outbox","group_id":999999})).await;
            assert_eq!(hidden,absent); assert_eq!(hidden.0,StatusCode::NOT_FOUND);
        }
        let id=issue(&f,"admin").await;
        assert_eq!(do_it(&f.db,"guest",json!({"action":"decline","id":id})).await.0,StatusCode::OK);
        assert!(!f.db.is_group_member(f.group,f.guest).await.unwrap());
        let id=issue(&f,"owner").await;
        assert_eq!(do_it(&f.db,"admin",json!({"action":"revoke","group_id":f.group,"id":id})).await.0,StatusCode::OK);
        assert_eq!(do_it(&f.db,"guest",json!({"action":"accept","id":id})).await.0,StatusCode::NOT_FOUND);
        let id=issue(&f,"owner").await;
        f.db.add_group_member(f.group,f.other,"member").await.unwrap();
        assert!(f.db.transfer_group_owner(f.group,f.manager,f.other).await.unwrap());
        assert!(f.db.transfer_group_owner(f.group,f.other,f.manager).await.unwrap());
        assert_eq!(do_it(&f.db,"guest",json!({"action":"accept","id":id})).await.0,StatusCode::NOT_FOUND);
    }
    #[tokio::test]
    async fn failed_audit_rolls_back_grant_and_cold_cache_matches_database() {
        let f=setup().await; let id=issue(&f,"owner").await;
        assert!(!f.db.is_group_member(f.group,f.guest).await.unwrap());
        sqlx::query("CREATE TRIGGER reject_group_invite_audit BEFORE INSERT ON audit WHEN NEW.action='group_invitation_accepted' BEGIN SELECT RAISE(ABORT,'fixture'); END")
            .execute(f.db.write()).await.unwrap();
        let result=do_it(&f.db,"guest",json!({"action":"accept","id":id})).await;
        assert_eq!(result.0,StatusCode::SERVICE_UNAVAILABLE);
        assert!(!f.db.is_group_member(f.group,f.guest).await.unwrap());
        assert_eq!(do_it(&f.db,"guest",json!({"action":"inbox"})).await.1["invitations"][0]["id"],id);
        sqlx::query("DROP TRIGGER reject_group_invite_audit").execute(f.db.write()).await.unwrap();
        assert_eq!(do_it(&f.db,"guest",json!({"action":"accept","id":id})).await.0,StatusCode::OK);
        let n:i64=sqlx::query_scalar("SELECT count(*) FROM audit WHERE org_id=? AND action='group_invitation_accepted'")
            .bind(f.org).fetch_one(f.db.read_only()).await.unwrap();
        assert_eq!(n,1);
    }
    #[tokio::test]
    async fn session_marker_method_restart_and_expiry_controls() {
        let f=setup().await;
        let res=warp::test::request().method("POST").path("/group-invitations")
            .header("cookie","authpad_session=gi-owner").json(&json!({"action":"issue","group_id":f.group,"recipient_id":f.guest}))
            .reply(&routes(f.db.clone())).await;
        assert_eq!(res.status(),StatusCode::FORBIDDEN);
        assert_eq!(do_it(&f.db,"missing",json!({"action":"inbox"})).await.0,StatusCode::UNAUTHORIZED);
        assert_eq!(warp::test::request().path("/group-invitations").reply(&routes(f.db.clone())).await.status(),StatusCode::METHOD_NOT_ALLOWED);
        let first=issue(&f,"owner").await;
        sqlx::query("UPDATE group_invitation SET boot_id=CASE WHEN substr(boot_id,1,1)='0' THEN '1'||substr(boot_id,2) ELSE '0'||substr(boot_id,2) END")
            .execute(f.db.write()).await.unwrap();
        assert_eq!(do_it(&f.db,"guest",json!({"action":"accept","id":first})).await.0,StatusCode::NOT_FOUND);
        let next=issue(&f,"owner").await;
        sqlx::query("UPDATE group_invitation SET created_at=1,expires_at=2").execute(f.db.write()).await.unwrap();
        assert_eq!(do_it(&f.db,"guest",json!({"action":"accept","id":next})).await.0,StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn portable_restore_never_restores_old_offers_even_with_identical_ids() {
        let f=setup().await;
        // A portable archive must retain an instance owner. Other fixtures
        // deliberately contain only organization-scoped participants.
        f.db.create_user_if_absent("fixture-root","Fixture owner","fixture-hash","root",None).await.unwrap();
        let old=issue(&f,"owner").await;
        let snapshot=f.db.export_snapshot().await.unwrap();
        assert!(!snapshot.contains_key("group_invitation"));
        let tables: Vec<(String,Vec<Value>)>=Database::MIGRATE_TABLES.iter().map(|name|
            ((*name).to_string(),snapshot[*name].as_array().unwrap().clone())).collect();
        f.db.import_replace_all(&tables).await.unwrap();
        assert_eq!(f.db.table_rows("group_invitation").await.unwrap(),0);
        assert_eq!(do_it(&f.db,"guest",json!({"action":"accept","id":old})).await.0,StatusCode::UNAUTHORIZED);
        f.db.create_session("gi-new-guest",f.guest,i64::MAX/2).await.unwrap();
        assert_eq!(do_it(&f.db,"new-guest",json!({"action":"accept","id":old})).await.0,StatusCode::NOT_FOUND);
        assert!(!f.db.is_group_member(f.group,f.guest).await.unwrap());
    }

}
