//! Purpose is bounded, plain text for one already-visible shared group.
//! It is not a channel directory, a join action or a permission change.
use super::{err, group_pins, manages_group, membership_actor, membership_group, polls::no_store, with_db};
use crate::{auth::{DatabaseBusy, Forbidden, SESSION_COOKIE}, database::{Database, Group}};
use serde::Deserialize;
use serde_json::{json, Map, Value};
use warp::{http::StatusCode, reply::{Reply, Response}, Filter, Rejection};

const MAX_BYTES: usize = 280;

fn valid_purpose(value: &str) -> bool {
    value.len() <= MAX_BYTES
        && (value.is_empty() || !value.trim().is_empty())
        && !value.chars().any(|c| c.is_control() || matches!(c, '\u{2028}' | '\u{2029}'))
}

fn shared(group: &Group) -> Result<(), Rejection> {
    if !matches!(group.scope.as_str(), "org" | "group") {
        return Err(warp::reject::custom(Forbidden));
    }
    Ok(())
}

fn busy(e: sqlx::Error) -> Rejection {
    warp::reject::custom(DatabaseBusy(e.into()))
}

fn snapshot(group: &Group, value: &str, can_manage: bool) -> Response {
    no_store(warp::reply::json(&json!({
        "group_id": group.id, "org_id": group.org_id, "scope": group.scope,
        "purpose": value, "can_manage": can_manage,
    })).into_response())
}

async fn read(group_id: i64, session: Option<String>, db: Database) -> Result<Response, Rejection> {
    let _gate = crate::access_gate().read().await;
    let actor = membership_actor(&db, session).await?;
    let group = membership_group(&db, &actor, group_id).await?;
    shared(&group)?;
    let value: String = sqlx::query_scalar("SELECT purpose FROM groups WHERE id=?")
        .bind(group.id).fetch_one(db.read_only()).await.map_err(busy)?;
    Ok(snapshot(&group, &value, manages_group(&actor, &group)))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PurposeChange {
    expected: String,
    purpose: String,
}

async fn change(group_id: i64, session: Option<String>, db: Database, body: PurposeChange)
    -> Result<Response, Rejection>
{
    let _gate = crate::access_gate().write().await;
    let actor = membership_actor(&db, session).await?;
    let group = membership_group(&db, &actor, group_id).await?;
    shared(&group)?;
    if !manages_group(&actor, &group) {
        return Err(warp::reject::custom(Forbidden));
    }
    if !valid_purpose(&body.expected) || !valid_purpose(&body.purpose) {
        return Ok(no_store(err(StatusCode::BAD_REQUEST, "purpose must be bounded plain text")));
    }
    // Compare the exact reviewed value, including the empty value. Permission
    // and scope were checked under the access gate; no other field is written.
    let rows = sqlx::query("UPDATE groups SET purpose=? WHERE id=? AND org_id=? AND purpose=?")
        .bind(&body.purpose).bind(group.id).bind(group.org_id).bind(&body.expected)
        .execute(db.write()).await.map_err(busy)?.rows_affected();
    if rows != 1 {
        return Ok(no_store(err(StatusCode::CONFLICT, "purpose changed; review the current value")));
    }
    Ok(snapshot(&group, &body.purpose, true))
}

pub(super) fn routes(db: Database) -> impl Filter<Extract = (Response,), Error = Rejection> + Clone {
    let cookie = warp::cookie::optional::<String>(SESSION_COOKIE);
    let read = warp::path!("groups" / i64 / "purpose")
        .and(warp::get()).and(cookie.clone()).and(with_db(db.clone())).and_then(read);
    let change = warp::path!("groups" / i64 / "purpose")
        .and(warp::put()).and(warp::header::exact("x-cortex-purpose-action", "1"))
        .and(cookie).and(with_db(db)).and(warp::body::content_length_limit(4096))
        .and(warp::body::json()).and_then(change);
    read.or(change).unify().boxed()
}

// A previous reader drops unknown columns, so a nonempty purpose needs an
// explicit new archive version. Empty purposes remain lossless in v1–4.
pub(super) fn archive_version(tables: &Map<String, Value>) -> i64 {
    if tables.get("groups").and_then(Value::as_array).is_some_and(|rows|
        rows.iter().any(|row| row["purpose"].as_str().is_some_and(|s| !s.is_empty())))
    {
        5
    } else {
        group_pins::archive_version(tables)
    }
}

pub(super) fn valid_archive_tables(manifest: &mut Value) -> bool {
    let v5 = manifest["cortex_export"].as_i64() == Some(5);
    let Some(tables) = manifest["tables"].as_object() else { return false; };
    let mut nonempty = false;
    if let Some(groups) = tables.get("groups") {
        let Some(rows) = groups.as_array() else { return false; };
        for row in rows {
            let Some(obj) = row.as_object() else { return false; };
            match obj.get("purpose") {
                None if !v5 => (),
                Some(Value::String(value)) if valid_purpose(value) => {
                    if !value.is_empty() {
                        if !v5 || !matches!(row["scope"].as_str(), Some("org" | "group")) {
                            return false;
                        }
                        nonempty = true;
                    }
                }
                _ => return false,
            }
        }
    }
    if !v5 {
        return group_pins::valid_archive_tables(manifest);
    }
    if !nonempty { return false; }
    // v5 is the existing complete v4 schema plus purpose. Temporarily adapt
    // only the version for the existing validators, then restore it before
    // the normal import path. No large archive clone or other mutation.
    let previous = std::mem::replace(&mut manifest["cortex_export"], json!(4));
    let valid = group_pins::valid_archive_tables(manifest);
    manifest["cortex_export"] = previous;
    valid
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{borrow::Cow, str::FromStr};
    use sqlx::{migrate::Migrator, sqlite::{SqliteConnectOptions, SqlitePoolOptions}};

    struct Fixture {
        _dir: tempfile::TempDir,
        db: Database,
        org: i64,
        foreign_org: i64,
        owner: i64,
        member: i64,
        group: i64,
        general: i64,
        foreign_group: i64,
        personal: i64,
    }

    async fn fixture() -> Fixture {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::new(&format!("sqlite://{}", dir.path().join("fixture.db").display())).await.unwrap();
        let org = db.create_org("Team", "team", 1).await.unwrap().id;
        let foreign_org = db.create_org("Other", "other", 1).await.unwrap().id;
        let mut ids = Vec::new();
        for (name, role, assigned) in [
            ("owner", "user", Some(org)), ("member", "user", Some(org)),
            ("outsider", "user", Some(org)), ("admin", "admin", Some(org)),
            ("foreign", "admin", Some(foreign_org)), ("root", "root", None),
        ] {
            db.create_user_if_absent(name, name, "fixture", role, assigned).await.unwrap();
            let id = db.get_user_by_email(name).await.unwrap().unwrap().id;
            db.create_session(&format!("purpose-{name}"), id, super::super::now_secs()+3600).await.unwrap();
            ids.push(id);
        }
        let group = db.create_group(org, "Shared", ids[0], 1, "group").await.unwrap().id;
        let general = db.create_group(org, "General", ids[0], 1, "org").await.unwrap().id;
        let foreign_group = db.create_group(foreign_org, "Foreign", ids[4], 1, "group").await.unwrap().id;
        let personal = db.create_group(org, "Personal", ids[0], 1, "personal").await.unwrap().id;
        db.add_group_member(group, ids[1], "member").await.unwrap();
        Fixture { _dir: dir, db, org, foreign_org, owner: ids[0], member: ids[1], group, general, foreign_group, personal }
    }

    async fn request(f: &Fixture, group: i64, actor: &str, body: Option<Value>, marker: bool)
        -> warp::http::Response<bytes::Bytes>
    {
        let mut req = warp::test::request()
            .path(&format!("/groups/{group}/purpose"))
            .header("cookie", format!("authpad_session=purpose-{actor}"));
        if marker { req = req.header("x-cortex-purpose-action", "1"); }
        if let Some(body) = body { req = req.method("PUT").json(&body); }
        else { req = req.method("GET"); }
        req.reply(&routes(f.db.clone()).recover(crate::auth::handle_rejection)).await
    }

    fn body(expected: &str, purpose: &str) -> Option<Value> {
        Some(json!({"expected":expected,"purpose":purpose}))
    }

    fn data(response: &warp::http::Response<bytes::Bytes>) -> Value {
        serde_json::from_slice(response.body()).unwrap()
    }

    #[tokio::test]
    async fn ordinary_member_reads_only_manager_changes_conflict_and_scope() {
        let f = fixture().await;
        let read = request(&f, f.group, "member", None, false).await;
        assert_eq!(read.status(), StatusCode::OK);
        assert_eq!(read.headers()["cache-control"], "no-store");
        assert_eq!(data(&read), json!({"group_id":f.group,"org_id":f.org,"scope":"group","purpose":"","can_manage":false}));
        for actor in ["outsider", "foreign"] {
            let hidden = request(&f, f.group, actor, None, false).await;
            let absent = request(&f, 999999, actor, None, false).await;
            assert_eq!((hidden.status(), hidden.body()), (absent.status(), absent.body()));
            assert_ne!(hidden.status(), StatusCode::OK);
        }
        assert_ne!(request(&f, f.personal, "root", None, false).await.status(), StatusCode::OK);
        assert_ne!(request(&f, f.group, "missing", None, false).await.status(), StatusCode::OK);
        assert_ne!(request(&f, f.group, "member", body("", "No"), true).await.status(), StatusCode::OK);
        assert_ne!(request(&f, f.group, "owner", body("", "No"), false).await.status(), StatusCode::OK);
        let saved = request(&f, f.group, "owner", body("", "<b>Plan the sprint</b>"), true).await;
        assert_eq!(saved.status(), StatusCode::OK);
        assert_eq!(data(&saved)["purpose"], "<b>Plan the sprint</b>");
        assert_eq!(data(&request(&f, f.group, "member", None, false).await)["purpose"], "<b>Plan the sprint</b>");
        assert_eq!(request(&f, f.group, "admin", body("", "Stale"), true).await.status(), StatusCode::CONFLICT);
        assert_eq!(request(&f, f.group, "admin", body("<b>Plan the sprint</b>", ""), true).await.status(), StatusCode::OK);
        assert_eq!(request(&f, f.general, "admin", body("", "Org news"), true).await.status(), StatusCode::OK);
        assert_eq!(data(&request(&f, f.general, "outsider", None, false).await)["purpose"], "Org news");
        assert_eq!(request(&f, f.foreign_group, "root", body("", "Other news"), true).await.status(), StatusCode::OK);
        assert_ne!(request(&f, f.foreign_group, "admin", body("Other news", "No"), true).await.status(), StatusCode::OK);
        assert_eq!(f.db.group_member_ids(f.group).await.unwrap(), vec![f.owner, f.member]);
        assert_eq!(f.db.get_group(f.group).await.unwrap().unwrap().name, "Shared");
        for invalid in ["\nline".to_string(), " ".to_string(), "é".repeat(141)] {
            assert_eq!(request(&f, f.group, "owner", body("", &invalid), true).await.status(), StatusCode::BAD_REQUEST);
        }
        assert_eq!(data(&request(&f, f.group, "member", None, false).await)["purpose"], "");
        f.db.remove_group_member(f.group, f.member).await.unwrap();
        let denied = request(&f, f.group, "member", None, false).await;
        let absent = request(&f, 999999, "member", None, false).await;
        assert_eq!((denied.status(), denied.body()), (absent.status(), absent.body()));
    }

    #[tokio::test]
    async fn purpose_archives_are_lossless_and_legacy_defaults_are_unchanged() {
        let f = fixture().await;
        assert_eq!(request(&f, f.group, "owner", body("", "Shared planning"), true).await.status(), StatusCode::OK);
        assert_eq!(request(&f, f.foreign_group, "root", body("", "Foreign discussion"), true).await.status(), StatusCode::OK);
        let snapshot = f.db.export_snapshot().await.unwrap();
        let scoped = f.db.export_org_snapshot(f.org).await.unwrap();
        assert_eq!(archive_version(&snapshot), 5);
        assert_eq!(archive_version(&scoped), 5);
        assert!(scoped["groups"].as_array().unwrap().iter().all(|g| g["org_id"] == f.org));
        let mut manifest = json!({"cortex_export":5,"tables":snapshot});
        assert!(valid_archive_tables(&mut manifest));
        assert_eq!(manifest["cortex_export"],5);
        assert!(!group_pins::valid_archive_tables(&manifest)); // previous reader
        for version in 1..=4 {
            let mut bad = manifest.clone();
            bad["cortex_export"] = json!(version);
            assert!(!valid_archive_tables(&mut bad));
            for row in bad["tables"]["groups"].as_array_mut().unwrap() {
                row["purpose"] = json!("");
            }
            assert!(valid_archive_tables(&mut bad));
            for row in bad["tables"]["groups"].as_array_mut().unwrap() {
                row.as_object_mut().unwrap().remove("purpose");
            }
            assert!(valid_archive_tables(&mut bad));
        }
        let mut bad = manifest.clone();
        bad["tables"]["groups"][0]["purpose"] = json!("x".repeat(281));
        assert!(!valid_archive_tables(&mut bad));
        let mut bad = manifest.clone();
        let personal = bad["tables"]["groups"].as_array_mut().unwrap().iter_mut()
            .find(|row|row["scope"]=="personal").unwrap();
        personal["purpose"] = json!("Should not exist");
        assert!(!valid_archive_tables(&mut bad));
        let mut bad = manifest.clone();
        bad["tables"]["groups"][0].as_object_mut().unwrap().remove("purpose");
        assert!(!valid_archive_tables(&mut bad));
        let tables = |m: &Value| -> Vec<(String, Vec<Value>)> {
            Database::MIGRATE_TABLES.iter().map(|n| (n.to_string(), m["tables"][*n].as_array().unwrap().clone())).collect()
        };
        f.db.import_replace_all(&tables(&manifest)).await.unwrap();
        assert_eq!(f.db.export_snapshot().await.unwrap()["groups"], manifest["tables"]["groups"]);
        let mut legacy = manifest.clone();
        legacy["cortex_export"] = json!(1);
        for row in legacy["tables"]["groups"].as_array_mut().unwrap() {
            row.as_object_mut().unwrap().remove("purpose");
        }
        assert!(valid_archive_tables(&mut legacy));
        f.db.import_replace_all(&tables(&legacy)).await.unwrap();
        let reopened = f.db.export_snapshot().await.unwrap();
        assert_eq!(archive_version(&reopened), 1);
        assert!(reopened["groups"].as_array().unwrap().iter().all(|g|g["purpose"]==""));
        assert_eq!(f.db.group_member_ids(f.group).await.unwrap(), vec![f.owner,f.member]);
        assert_eq!(f.db.get_group(f.foreign_group).await.unwrap().unwrap().org_id,f.foreign_org);
    }

    #[tokio::test]
    async fn additive_migration_preserves_legacy_control_and_tenant_rows() {
        let dir = tempfile::tempdir().unwrap();
        let legacy_pool = |name: &str| format!("sqlite://{}", dir.path().join(name).display());
        let control_uri = legacy_pool("control.db");
        let tenant_uri = legacy_pool("org-1.db");
        let migrator = sqlx::migrate!();
        let legacy = Migrator {
            migrations: Cow::Owned(migrator.iter().filter(|m| m.version <= 45).cloned().collect()),
            ignore_missing: false, locking: true,
        };
        for uri in [&control_uri, &tenant_uri] {
            let options = SqliteConnectOptions::from_str(uri).unwrap().create_if_missing(true);
            let pool = SqlitePoolOptions::new().max_connections(1).connect_with(options).await.unwrap();
            legacy.run(&pool).await.unwrap();
            sqlx::query("INSERT INTO org(id,name,slug,created_at) VALUES(1,'Legacy','legacy',1)").execute(&pool).await.unwrap();
            sqlx::query("INSERT INTO users(id,email,name,password_hash,role,org_id) VALUES(1,'legacy@example.invalid','Legacy','fixture','user',1)").execute(&pool).await.unwrap();
            sqlx::query("INSERT INTO groups(id,org_id,name,scope,created_by,created_at) VALUES(1,1,'Legacy group','group',1,1)").execute(&pool).await.unwrap();
            sqlx::query("INSERT INTO group_member(group_id,user_id,role) VALUES(1,1,'owner')").execute(&pool).await.unwrap();
            sqlx::query("INSERT INTO document(id,text) VALUES('legacy-document','Legacy content')").execute(&pool).await.unwrap();
            pool.close().await;
        }
        let control = Database::new(&control_uri).await.unwrap();
        let tenant = Database::open_org(&tenant_uri).await.unwrap();
        for db in [&control, &tenant] {
            let row: (String, String) = sqlx::query_as("SELECT name,purpose FROM groups WHERE id=1").fetch_one(db.read_only()).await.unwrap();
            assert_eq!(row, ("Legacy group".to_string(), "".to_string()));
            assert_eq!(db.group_member_ids(1).await.unwrap(), vec![1]);
            let document: String = sqlx::query_scalar("SELECT text FROM document WHERE id='legacy-document'").fetch_one(db.read_only()).await.unwrap();
            assert_eq!(document, "Legacy content");
            let version = crate::databases::schema_version(db).await.unwrap();
            assert!(version >= 46);
            assert_eq!(version, crate::databases::expected_version());
        }
    }
}
