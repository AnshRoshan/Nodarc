//! Explicit project management handoff. This changes only the existing
//! workspace-specific manager field: no group membership, file ownership,
//! editor access, or content changes are implied.

use super::{err, manages_group, membership_actor, membership_group, now_secs, with_db};
use crate::{
    auth::{DatabaseBusy, Forbidden, Unauthorized, SESSION_COOKIE},
    database::Database,
};
use serde::Deserialize;
use serde_json::json;
use warp::{http::StatusCode, reply::Response, Filter, Rejection, Reply};

// A compare-and-set on the current project and group, with the actor's live
// session/management authority and target's existing group access checked in
// the same write. The HTTP gate prevents scope-changing routes from crossing
// the operation, while this statement independently refuses stale state.
const HANDOFF: &str = "
    UPDATE workspace SET created_by=?1
    WHERE id=?2 AND created_by=?3 AND group_id=?4 AND ?1<>?3
      AND EXISTS (
          SELECT 1 FROM groups g
          JOIN users target ON target.id=?1
          JOIN session s ON s.token_digest=?5 AND s.user_id=?6
          JOIN users actor ON actor.id=s.user_id
          WHERE g.id=workspace.group_id AND g.org_id=?7
            AND g.scope IN ('group','org')
            AND s.expires_at>CAST(strftime('%s','now') AS INTEGER)
            AND target.org_id=g.org_id AND target.role IN ('user','admin')
            AND (
                g.scope='org' OR EXISTS (
                    SELECT 1 FROM group_member gm
                    WHERE gm.group_id=g.id AND gm.user_id=target.id
                )
            )
            AND (
                actor.role='root' OR (
                    actor.org_id=g.org_id AND (
                        actor.role='admin' OR (
                            actor.role='user'
                            AND (workspace.created_by=actor.id OR g.created_by=actor.id)
                            AND (
                                g.scope='org' OR EXISTS (
                                    SELECT 1 FROM group_member gm
                                    WHERE gm.group_id=g.id AND gm.user_id=actor.id
                                )
                            )
                        )
                    )
                )
            )
      )";

// Respect the existing instance audit preference, checked within the same
// transaction. When enabled, an audit-write failure must not leave the new
// manager installed without the corresponding successful lifecycle record.
const AUDIT: &str = "
    INSERT INTO audit (org_id,user_id,action,detail,created_at)
    SELECT ?1,?2,'transfer_workspace_owner',?3,?4
    WHERE NOT EXISTS (
        SELECT 1 FROM app_setting WHERE key='audit_enabled' AND value='0'
    )";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Handoff {
    user_id: i64,
    expected_owner_id: i64,
    expected_group_id: i64,
}

async fn write_handoff(
    db: &Database,
    token: &str,
    actor_id: i64,
    workspace_id: i64,
    org_id: i64,
    request: &Handoff,
) -> Result<bool, sqlx::Error> {
    let mut tx = db.write().begin().await?;
    let changed = sqlx::query(HANDOFF)
        .bind(request.user_id)
        .bind(workspace_id)
        .bind(request.expected_owner_id)
        .bind(request.expected_group_id)
        .bind(crate::auth::session_token_digest(token))
        .bind(actor_id)
        .bind(org_id)
        .execute(&mut *tx)
        .await?;
    if changed.rows_affected() != 1 {
        tx.rollback().await?;
        return Ok(false);
    }

    let detail = format!(
        "workspace_id={} previous_owner_id={} new_owner_id={}",
        workspace_id, request.expected_owner_id, request.user_id
    );
    sqlx::query(AUDIT)
        .bind(org_id)
        .bind(actor_id)
        .bind(detail)
        .bind(now_secs())
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(true)
}

fn conflict() -> Response {
    err(
        StatusCode::CONFLICT,
        "workspace ownership, group, or target access changed; refresh and confirm again",
    )
}

async fn handoff(
    workspace_id: i64,
    session: Option<String>,
    db: Database,
    marker: String,
    request: Handoff,
) -> Result<Response, Rejection> {
    if marker != "1" {
        return Err(warp::reject::custom(Forbidden));
    }
    let token = session.ok_or_else(|| warp::reject::custom(Unauthorized))?;
    let _gate = crate::access_gate().write().await;
    let actor = membership_actor(&db, Some(token.clone())).await?;
    let workspace = db
        .get_workspace(workspace_id)
        .await
        .map_err(|e| warp::reject::custom(DatabaseBusy(e)))?
        .ok_or_else(|| warp::reject::custom(Forbidden))?;
    let group = membership_group(&db, &actor, workspace.group_id).await?;

    // Same management authority as rename/delete/move/merge, but checked on
    // the fresh workspace and group under the gate, not on client-supplied IDs.
    if actor.id != workspace.created_by && !manages_group(&actor, &group) {
        return Err(warp::reject::custom(Forbidden));
    }
    if !matches!(group.scope.as_str(), "org" | "group") {
        return Ok(err(
            StatusCode::BAD_REQUEST,
            "personal workspaces do not support ownership handoff",
        ));
    }
    if workspace.created_by != request.expected_owner_id
        || group.id != request.expected_group_id
        || request.user_id == workspace.created_by
        || request.user_id <= 0
    {
        return Ok(conflict());
    }

    match write_handoff(&db, &token, actor.id, workspace.id, group.org_id, &request).await {
        Ok(true) => Ok(warp::reply::json(&json!({"ok":true})).into_response()),
        Ok(false) => Ok(conflict()),
        Err(_) => {
            // Do not echo database details, credentials, account names, or
            // transferred content in failures.
            log::warn!("workspace ownership transaction failed");
            Ok(err(
                StatusCode::INTERNAL_SERVER_ERROR,
                "could not transfer workspace ownership",
            ))
        }
    }
}

pub(super) fn routes(
    db: Database,
) -> impl Filter<Extract = (Response,), Error = Rejection> + Clone {
    warp::path!("workspaces" / i64 / "owner")
        .and(warp::post())
        .and(warp::cookie::optional::<String>(SESSION_COOKIE))
        .and(with_db(db))
        .and(warp::header::<String>("x-cortex-membership-action"))
        .and(warp::body::content_length_limit(4096))
        .and(warp::body::json())
        .and_then(handoff)
        .boxed()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::database::PersistedDocument;
    use serde_json::Value;
    use std::sync::Arc;

    struct Fixture {
        _tmp: tempfile::NamedTempFile,
        db: Database,
        org: i64,
        root: i64,
        group_owner: i64,
        creator: i64,
        target: i64,
        other_member: i64,
        outsider: i64,
        admin: i64,
        foreign: i64,
        group: i64,
        workspace: i64,
        second_workspace: i64,
        personal_group: i64,
        personal_workspace: i64,
        org_group: i64,
        org_workspace: i64,
    }

    async fn fixture() -> Fixture {
        let tmp = tempfile::NamedTempFile::new().unwrap();
        let db = Database::new(&format!("sqlite://{}", tmp.path().display()))
            .await
            .unwrap();
        let org = db.create_org("Example", "example", 1).await.unwrap().id;
        let other_org = db.create_org("Other", "other", 1).await.unwrap().id;
        let mut users = Vec::new();
        for (name, role, org_id) in [
            ("root", "root", None),
            ("group-owner", "user", Some(org)),
            ("creator", "user", Some(org)),
            ("target", "user", Some(org)),
            ("other-member", "user", Some(org)),
            ("outsider", "user", Some(org)),
            ("admin", "admin", Some(org)),
            ("foreign", "admin", Some(other_org)),
        ] {
            db.create_user_if_absent(name, name, "fixture-hash", role, org_id)
                .await
                .unwrap();
            let id = db.get_user_by_email(name).await.unwrap().unwrap().id;
            db.create_session(&format!("project-{name}"), id, now_secs() + 3600)
                .await
                .unwrap();
            users.push(id);
        }
        let group = db
            .create_group(org, "Shared", users[1], 1, "group")
            .await
            .unwrap()
            .id;
        for id in [users[2], users[3], users[4]] {
            db.add_group_member(group, id, "member").await.unwrap();
        }
        let workspace = db
            .create_workspace(group, "Project", users[2], 1)
            .await
            .unwrap()
            .id;
        let second_workspace = db
            .create_workspace(group, "Other project", users[1], 1)
            .await
            .unwrap()
            .id;
        let personal_group = db
            .create_group(org, "Personal", users[2], 1, "personal")
            .await
            .unwrap()
            .id;
        let personal_workspace = db
            .create_workspace(personal_group, "Private", users[2], 1)
            .await
            .unwrap()
            .id;
        let org_group = db
            .create_group(org, "Everyone", users[1], 1, "org")
            .await
            .unwrap()
            .id;
        let org_workspace = db
            .create_workspace(org_group, "Org project", users[2], 1)
            .await
            .unwrap()
            .id;
        Fixture {
            _tmp: tmp,
            db,
            org,
            root: users[0],
            group_owner: users[1],
            creator: users[2],
            target: users[3],
            other_member: users[4],
            outsider: users[5],
            admin: users[6],
            foreign: users[7],
            group,
            workspace,
            second_workspace,
            personal_group,
            personal_workspace,
            org_group,
            org_workspace,
        }
    }

    fn request(method: &str, path: &str, who: &str) -> warp::test::RequestBuilder {
        warp::test::request()
            .method(method)
            .path(path)
            .header("cookie", format!("authpad_session=project-{who}"))
    }
    fn transfer(
        ws: i64,
        who: &str,
        expected: i64,
        group: i64,
        target: i64,
    ) -> warp::test::RequestBuilder {
        request("POST", &format!("/workspaces/{ws}/owner"), who)
            .header("x-cortex-membership-action", "1")
            .json(&json!({"user_id":target,"expected_owner_id":expected,"expected_group_id":group}))
    }
    async fn owner(db: &Database, id: i64) -> i64 {
        db.get_workspace(id).await.unwrap().unwrap().created_by
    }
    async fn audit_count(db: &Database) -> i64 {
        sqlx::query_scalar("SELECT count(*) FROM audit WHERE action='transfer_workspace_owner'")
            .fetch_one(db.read_only())
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn handoff_is_scoped_and_preserves_edit_permissions_and_live_state() {
        let f = fixture().await;
        let live: crate::LiveDocs = Default::default();
        let boards: crate::LiveBoards = Default::default();
        let file =
            f.db.create_file(f.workspace, "plan.md", "project-note", "text", None, 1)
                .await
                .unwrap();
        let board =
            f.db.create_uploaded_file(
                f.workspace,
                "diagram.excalidraw",
                "project-board",
                Some("application/json"),
                None,
                b"fixture scene",
                1,
            )
            .await
            .unwrap();
        let pad = Arc::new(crate::rustpad::Rustpad::from(PersistedDocument {
            text: "current unsaved team edit".into(),
            language: None,
        }));
        live.insert(file.doc_id.clone(), crate::Document::new(pad.clone(), None));
        boards.insert(board.id, Arc::new(crate::board::BoardHub::default()));
        let api = super::super::routes(f.db.clone(), live.clone(), boards.clone(), None)
            .recover(crate::auth::handle_rejection);

        // A current editor is not automatically a manager; no target may
        // acquire a membership or cross an organization via this operation.
        for who in ["other-member", "outsider", "foreign"] {
            assert_eq!(
                transfer(f.workspace, who, f.creator, f.group, f.target)
                    .reply(&api)
                    .await
                    .status(),
                StatusCode::FORBIDDEN
            );
        }
        for target in [f.root, f.outsider, f.admin, f.foreign, f.creator] {
            assert_eq!(
                transfer(f.workspace, "creator", f.creator, f.group, target)
                    .reply(&api)
                    .await
                    .status(),
                StatusCode::CONFLICT
            );
        }
        assert_eq!(
            transfer(f.workspace, "creator", f.target, f.group, f.other_member)
                .reply(&api)
                .await
                .status(),
            StatusCode::CONFLICT
        );
        assert_eq!(
            transfer(f.workspace, "creator", f.creator, f.org_group, f.target)
                .reply(&api)
                .await
                .status(),
            StatusCode::CONFLICT
        );
        assert_eq!(
            transfer(
                f.personal_workspace,
                "creator",
                f.creator,
                f.personal_group,
                f.target
            )
            .reply(&api)
            .await
            .status(),
            StatusCode::BAD_REQUEST
        );
        let unmarked = request(
            "POST",
            &format!("/workspaces/{}/owner", f.workspace),
            "creator",
        )
        .json(
            &json!({"user_id":f.target,"expected_owner_id":f.creator,"expected_group_id":f.group}),
        )
        .reply(&api)
        .await;
        assert!(!unmarked.status().is_success());
        assert_eq!(owner(&f.db, f.workspace).await, f.creator);
        assert_eq!(audit_count(&f.db).await, 0);

        let members: Vec<(i64, String)> = sqlx::query_as(
            "SELECT user_id,role FROM group_member WHERE group_id=? ORDER BY user_id",
        )
        .bind(f.group)
        .fetch_all(f.db.read_only())
        .await
        .unwrap();
        let result = transfer(f.workspace, "creator", f.creator, f.group, f.target)
            .reply(&api)
            .await;
        assert_eq!(result.status(), StatusCode::OK);
        assert_eq!(
            serde_json::from_slice::<Value>(result.body()).unwrap(),
            json!({"ok":true})
        );
        assert_eq!(owner(&f.db, f.workspace).await, f.target);
        let current: Vec<(i64, String)> = sqlx::query_as(
            "SELECT user_id,role FROM group_member WHERE group_id=? ORDER BY user_id",
        )
        .bind(f.group)
        .fetch_all(f.db.read_only())
        .await
        .unwrap();
        assert_eq!(members, current);
        assert_eq!(audit_count(&f.db).await, 1);
        let detail: (i64, i64, String) = sqlx::query_as(
            "SELECT org_id,user_id,detail FROM audit WHERE action='transfer_workspace_owner'",
        )
        .fetch_one(f.db.read_only())
        .await
        .unwrap();
        assert_eq!(
            detail,
            (
                f.org,
                f.creator,
                format!(
                    "workspace_id={} previous_owner_id={} new_owner_id={}",
                    f.workspace, f.creator, f.target
                )
            )
        );
        assert!(!pad.killed(), "group editor access did not change");
        assert!(live.contains_key(&file.doc_id));
        assert!(boards.contains_key(&board.id));
        assert_eq!(
            f.db.get_file(file.id).await.unwrap().unwrap().doc_id,
            file.doc_id
        );
        assert_eq!(
            f.db.load_blob(board.id).await.unwrap().unwrap().as_slice(),
            b"fixture scene"
        );

        // Existing manager operations now read the new owner. The old project
        // manager still edits as a group member, but cannot rename/delete,
        // move, or merge this project solely on their former authority.
        let path = format!("/workspaces/{}", f.workspace);
        assert_eq!(
            request("GET", &path, "creator").reply(&api).await.status(),
            StatusCode::OK
        );
        assert_eq!(
            request("GET", &format!("/files/{}/raw", file.id), "creator")
                .reply(&api)
                .await
                .status(),
            StatusCode::OK
        );
        assert_eq!(
            request("PUT", &path, "creator")
                .json(&json!({"name":"denied"}))
                .reply(&api)
                .await
                .status(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            request("DELETE", &path, "creator")
                .reply(&api)
                .await
                .status(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            request("PUT", &format!("{path}/group"), "creator")
                .json(&json!({"group_id":f.group}))
                .reply(&api)
                .await
                .status(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            request("POST", &format!("{path}/merge"), "creator")
                .json(&json!({"target_workspace_id":f.second_workspace}))
                .reply(&api)
                .await
                .status(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            request("POST", "/files", "creator")
                .json(&json!({"workspace_id":f.workspace,"path":"after-handoff.md"}))
                .reply(&api)
                .await
                .status(),
            StatusCode::OK
        );
        for who in ["target", "group-owner", "admin"] {
            assert_eq!(
                request("PUT", &path, who)
                    .json(&json!({"name":"Managed project"}))
                    .reply(&api)
                    .await
                    .status(),
                StatusCode::OK
            );
        }
        assert!(!pad.killed());
        assert!(boards.contains_key(&board.id));
        assert_eq!(owner(&f.db, f.workspace).await, f.target);

        // In an organization-scope group, same-organization users already
        // have edit access without an explicit group membership row.
        assert!(!f.db.is_group_member(f.org_group, f.outsider).await.unwrap());
        assert_eq!(
            transfer(
                f.org_workspace,
                "creator",
                f.creator,
                f.org_group,
                f.outsider
            )
            .reply(&api)
            .await
            .status(),
            StatusCode::OK
        );
        assert_eq!(owner(&f.db, f.org_workspace).await, f.outsider);
        assert!(!f.db.is_group_member(f.org_group, f.outsider).await.unwrap());
    }

    #[tokio::test]
    async fn stale_concurrent_reparented_and_restored_requests_cannot_reassign() {
        let f = fixture().await;
        let api = super::super::routes(f.db.clone(), Default::default(), Default::default(), None)
            .recover(crate::auth::handle_rejection);
        let (a, b) = tokio::join!(
            transfer(f.workspace, "root", f.creator, f.group, f.target).reply(&api),
            transfer(f.workspace, "admin", f.creator, f.group, f.other_member).reply(&api),
        );
        assert!(matches!(
            (a.status(), b.status()),
            (StatusCode::OK, StatusCode::CONFLICT) | (StatusCode::CONFLICT, StatusCode::OK)
        ));
        let winner = owner(&f.db, f.workspace).await;
        assert!([f.target, f.other_member].contains(&winner));
        assert_eq!(audit_count(&f.db).await, 1);

        // A confirmation from the previous group must not apply after moving
        // the project, even if the root actor can manage both groups.
        let ws = f.db.get_workspace(f.workspace).await.unwrap().unwrap();
        f.db.move_workspace_to_group(&ws, f.org_group)
            .await
            .unwrap();
        assert_eq!(
            transfer(f.workspace, "root", winner, f.group, f.creator)
                .reply(&api)
                .await
                .status(),
            StatusCode::CONFLICT
        );
        assert_eq!(owner(&f.db, f.workspace).await, winner);
        assert_eq!(audit_count(&f.db).await, 1);

        // A request waiting at the mutation gate must resolve its actual
        // cookie after a restore, not inherit the reused numeric user ID.
        let snapshot = f.db.export_snapshot().await.unwrap();
        let tables: Vec<(String, Vec<Value>)> = Database::MIGRATE_TABLES
            .iter()
            .map(|table| {
                (
                    table.to_string(),
                    snapshot[*table].as_array().unwrap().clone(),
                )
            })
            .collect();
        assert!(f
            .db
            .get_session_user("project-root", now_secs())
            .await
            .unwrap()
            .is_some());
        let gate = crate::access_gate().write().await;
        let waiting = transfer(f.workspace, "root", winner, f.org_group, f.creator).reply(&api);
        tokio::pin!(waiting);
        assert!(futures::poll!(&mut waiting).is_pending());
        f.db.import_replace_all(&tables).await.unwrap();
        drop(gate);
        assert_eq!(waiting.await.status(), StatusCode::UNAUTHORIZED);
        assert_eq!(owner(&f.db, f.workspace).await, winner);
        f.db.create_session("project-new-root", f.root, now_secs() + 3600)
            .await
            .unwrap();
        assert_eq!(
            transfer(f.workspace, "new-root", winner, f.org_group, f.creator)
                .reply(&api)
                .await
                .status(),
            StatusCode::OK
        );
        assert_eq!(owner(&f.db, f.workspace).await, f.creator);
    }

    #[tokio::test]
    async fn audit_failure_rolls_back_handoff_and_explicit_audit_preference_is_honored() {
        let f = fixture().await;
        let api = super::super::routes(f.db.clone(), Default::default(), Default::default(), None)
            .recover(crate::auth::handle_rejection);
        sqlx::query(
            "CREATE TRIGGER fixture_reject_handoff_audit BEFORE INSERT ON audit
             WHEN NEW.action='transfer_workspace_owner'
             BEGIN SELECT RAISE(ABORT,'fixture'); END",
        )
        .execute(f.db.write())
        .await
        .unwrap();
        assert_eq!(
            transfer(f.workspace, "group-owner", f.creator, f.group, f.target)
                .reply(&api)
                .await
                .status(),
            StatusCode::INTERNAL_SERVER_ERROR
        );
        assert_eq!(owner(&f.db, f.workspace).await, f.creator);
        assert_eq!(audit_count(&f.db).await, 0);
        f.db.set_setting("audit_enabled", "0").await.unwrap();
        assert_eq!(
            transfer(f.workspace, "group-owner", f.creator, f.group, f.target)
                .reply(&api)
                .await
                .status(),
            StatusCode::OK
        );
        assert_eq!(owner(&f.db, f.workspace).await, f.target);
        assert_eq!(audit_count(&f.db).await, 0);
        // Same-org administrators retain their existing management authority,
        // but a target in a shared group must actually be enrolled.
        assert_eq!(
            transfer(f.workspace, "admin", f.target, f.group, f.admin)
                .reply(&api)
                .await
                .status(),
            StatusCode::CONFLICT
        );
        assert_eq!(owner(&f.db, f.workspace).await, f.target);
        assert_eq!(
            f.db.get_group(f.group).await.unwrap().unwrap().created_by,
            f.group_owner
        );
    }
}
