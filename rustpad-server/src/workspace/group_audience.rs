//! Read-only explanation of current group access. This is not a directory of
//! hidden rooms, a join or invite action, or a list of identities. Counts
//! exclude instance-owner accounts; their access is described as policy only.

use super::{epk_header, polls::no_store, with_db};
use crate::{
    auth::{DatabaseBusy, Unauthorized, SESSION_COOKIE},
    crypto,
    database::Database,
};
use serde_json::{json, Value};
use warp::{http::StatusCode, reply::Response, Filter, Rejection};

const LIVE_SESSION: &str = "
    SELECT EXISTS(
        SELECT 1 FROM session s JOIN users u ON u.id=s.user_id
        WHERE s.token_digest=?1 AND s.expires_at>CAST(strftime('%s','now') AS INTEGER)
    )";

// Authorize and calculate both counts in one current SQLite snapshot. This
// mirrors existing group/workspace access: root bypass, same-org admin bypass,
// otherwise organization scope, own personal scope, or actual group membership.
// It deliberately does not inspect any other group or return identity rows.
const AUDIENCE: &str = "
    WITH visible AS (
        SELECT g.id, g.org_id, g.scope, g.created_by,
               viewer.id AS viewer_id, viewer.role AS viewer_role,
               (viewer.role IN ('root','admin') OR g.created_by=viewer.id) AS manages
        FROM groups g
        JOIN session s ON s.token_digest=?1
        JOIN users viewer ON viewer.id=s.user_id
        WHERE g.id=?2
          AND g.scope IN ('org','personal','group')
          AND s.expires_at>CAST(strftime('%s','now') AS INTEGER)
          AND (
              viewer.role='root'
              OR (viewer.org_id=g.org_id AND (
                  viewer.role='admin'
                  OR (viewer.role='user' AND (
                      g.scope='org'
                      OR (g.scope='personal' AND g.created_by=viewer.id)
                      OR (g.scope='group' AND EXISTS(
                          SELECT 1 FROM group_member gm
                          WHERE gm.group_id=g.id AND gm.user_id=viewer.id
                      ))
                  ))
              ))
          )
    )
    SELECT v.scope,
           (
               SELECT count(*) FROM users u
               WHERE u.org_id=v.org_id AND u.role IN ('user','admin')
                 AND (
                     u.role='admin' OR v.scope='org'
                     OR (v.scope='personal' AND u.id=v.created_by)
                     OR (v.scope='group' AND EXISTS(
                         SELECT 1 FROM group_member gm
                         WHERE gm.group_id=v.id AND gm.user_id=u.id
                     ))
                 )
           ) AS effective_org_accounts,
           CASE WHEN v.scope='group' THEN (
               SELECT count(*) FROM group_member gm
               JOIN users u ON u.id=gm.user_id
               WHERE gm.group_id=v.id AND u.org_id=v.org_id
                 AND u.role IN ('user','admin')
           ) ELSE NULL END AS explicitly_enrolled_org_accounts,
           CASE
               WHEN v.viewer_role='root' THEN 'instance_owner'
               WHEN v.viewer_role='admin' THEN 'organization_admin'
               WHEN v.scope='org' THEN 'organization_member'
               WHEN v.scope='personal' THEN 'personal_owner'
               WHEN v.created_by=v.viewer_id THEN 'shared_group_owner'
               ELSE 'shared_group_member'
           END AS reason,
           v.manages AS can_manage_group,
           (v.scope='group' AND v.manages) AS can_manage_members,
           (v.scope='group' AND v.manages) AS can_transfer_group_ownership,
           (v.scope='group' AND v.viewer_role='user' AND v.created_by<>v.viewer_id) AS can_leave_group
    FROM visible v";

#[derive(sqlx::FromRow)]
struct Audience {
    scope: String,
    effective_org_accounts: i64,
    explicitly_enrolled_org_accounts: Option<i64>,
    reason: String,
    can_manage_group: bool,
    can_manage_members: bool,
    can_transfer_group_ownership: bool,
    can_leave_group: bool,
}

impl Audience {
    fn public(self) -> Value {
        json!({
            "scope":self.scope,
            "effective_org_accounts":self.effective_org_accounts,
            "explicitly_enrolled_org_accounts":self.explicitly_enrolled_org_accounts,
            "policy":{
                "organization_admins_can_access":true,
                "instance_owner_can_access":true,
            },
            "viewer":{
                "reason":self.reason,
                "can_manage_group":self.can_manage_group,
                "can_manage_members":self.can_manage_members,
                "can_transfer_group_ownership":self.can_transfer_group_ownership,
                "can_leave_group":self.can_leave_group,
            },
        })
    }
}

fn busy(e: sqlx::Error) -> Rejection {
    warp::reject::custom(DatabaseBusy(e.into()))
}

async fn audience(
    group_id: i64,
    session: Option<String>,
    db: Database,
    epk: Option<String>,
) -> Result<Response, Rejection> {
    let token = session.ok_or_else(|| warp::reject::custom(Unauthorized))?;
    // A group/org/account scope change or whole-instance restore uses the
    // writer. Resolve the actual cookie after waiting, not a cached User.
    let _gate = crate::access_gate().read().await;
    let valid = sqlx::query_scalar::<_, bool>(LIVE_SESSION)
        .bind(crate::auth::session_token_digest(&token))
        .fetch_one(db.read_only())
        .await
        .map_err(busy)?;
    if !valid {
        return Err(warp::reject::custom(Unauthorized));
    }
    let found = sqlx::query_as::<_, Audience>(AUDIENCE)
        .bind(crate::auth::session_token_digest(&token))
        .bind(group_id)
        .fetch_optional(db.read_only())
        .await
        .map_err(busy)?;
    let missing = found.is_none();
    let mut reply = no_store(crypto::seal_reply(
        &epk,
        &json!({"audience":found.map(Audience::public)}),
    ));
    if missing {
        // Inaccessible and nonexistent rooms are indistinguishable. Losing
        // the live session between the two reads also returns no audience.
        *reply.status_mut() = StatusCode::NOT_FOUND;
    }
    Ok(reply)
}

pub(super) fn routes(
    db: Database,
) -> impl Filter<Extract = (Response,), Error = Rejection> + Clone {
    warp::path!("groups" / i64 / "audience")
        .and(warp::get())
        .and(warp::cookie::optional::<String>(SESSION_COOKIE))
        .and(with_db(db))
        .and(epk_header())
        .and_then(audience)
        .boxed()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    struct Fixture {
        _tmp: tempfile::NamedTempFile,
        db: Database,
        other_org: i64,
        root: i64,
        owner: i64,
        member: i64,
        outsider: i64,
        admin: i64,
        other_admin: i64,
        foreign: i64,
        group: i64,
        personal: i64,
        org_group: i64,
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
            ("owner", "user", Some(org)),
            ("member", "user", Some(org)),
            ("outsider", "user", Some(org)),
            ("admin", "admin", Some(org)),
            ("other-admin", "admin", Some(org)),
            ("foreign", "admin", Some(other_org)),
        ] {
            db.create_user_if_absent(name, name, "fixture-hash", role, org_id)
                .await
                .unwrap();
            let id = db.get_user_by_email(name).await.unwrap().unwrap().id;
            db.create_session(
                &format!("audience-{name}"),
                id,
                super::super::now_secs() + 3600,
            )
            .await
            .unwrap();
            users.push(id);
        }
        let group = db
            .create_group(org, "Shared fixture", users[1], 1, "group")
            .await
            .unwrap()
            .id;
        db.add_group_member(group, users[2], "member")
            .await
            .unwrap();
        db.add_group_member(group, users[4], "member")
            .await
            .unwrap();
        let personal = db
            .create_group(org, "Personal fixture", users[1], 1, "personal")
            .await
            .unwrap()
            .id;
        // Historical org-wide groups remain supported by the scope rule.
        let org_group = db
            .create_group(org, "Legacy org fixture", users[1], 1, "org")
            .await
            .unwrap()
            .id;
        Fixture {
            _tmp: tmp,
            db,
            other_org,
            root: users[0],
            owner: users[1],
            member: users[2],
            outsider: users[3],
            admin: users[4],
            other_admin: users[5],
            foreign: users[6],
            group,
            personal,
            org_group,
        }
    }

    fn request(group: i64, who: &str) -> warp::test::RequestBuilder {
        warp::test::request()
            .path(&format!("/groups/{group}/audience"))
            .header("cookie", format!("authpad_session=audience-{who}"))
    }

    fn body(response: &warp::http::Response<bytes::Bytes>, status: StatusCode) -> Value {
        assert_eq!(response.status(), status, "{:?}", response.body());
        assert_eq!(response.headers()["cache-control"], "no-store");
        serde_json::from_slice(response.body()).unwrap()
    }

    fn expect(
        scope: &str,
        effective: i64,
        enrolled: Option<i64>,
        reason: &str,
        manager: bool,
        leave: bool,
    ) -> Value {
        json!({"audience":{
            "scope":scope,
            "effective_org_accounts":effective,
            "explicitly_enrolled_org_accounts":enrolled,
            "policy":{"organization_admins_can_access":true,"instance_owner_can_access":true},
            "viewer":{
                "reason":reason,"can_manage_group":manager,
                "can_manage_members":scope=="group"&&manager,
                "can_transfer_group_ownership":scope=="group"&&manager,
                "can_leave_group":leave,
            }
        }})
    }

    #[tokio::test]
    async fn effective_audience_counts_and_own_capabilities_match_existing_group_scope() {
        let f = fixture().await;
        let api = super::super::routes(f.db.clone(), Default::default(), Default::default(), None)
            .recover(crate::auth::handle_rejection);
        // Legacy stale foreign/root enrollment cannot inflate eligible counts
        // or grant the foreign account access.
        f.db.add_group_member(f.group, f.root, "member")
            .await
            .unwrap();
        f.db.add_group_member(f.group, f.foreign, "member")
            .await
            .unwrap();
        // Membership rows have no authority in personal/org-wide scopes.
        f.db.add_group_member(f.personal, f.outsider, "member")
            .await
            .unwrap();
        f.db.add_group_member(f.org_group, f.foreign, "member")
            .await
            .unwrap();

        for (who, reason, manage, leave) in [
            ("root", "instance_owner", true, false),
            ("owner", "shared_group_owner", true, false),
            ("member", "shared_group_member", false, true),
            ("admin", "organization_admin", true, false),
            ("other-admin", "organization_admin", true, false),
        ] {
            assert_eq!(
                body(&request(f.group, who).reply(&api).await, StatusCode::OK),
                expect("group", 4, Some(3), reason, manage, leave)
            );
        }
        for (who, reason) in [
            ("root", "instance_owner"),
            ("owner", "personal_owner"),
            ("admin", "organization_admin"),
            ("other-admin", "organization_admin"),
        ] {
            assert_eq!(
                body(&request(f.personal, who).reply(&api).await, StatusCode::OK),
                expect("personal", 3, None, reason, true, false)
            );
        }
        for (who, reason, manage) in [
            ("root", "instance_owner", true),
            ("owner", "organization_member", true),
            ("member", "organization_member", false),
            ("outsider", "organization_member", false),
            ("admin", "organization_admin", true),
            ("other-admin", "organization_admin", true),
        ] {
            assert_eq!(
                body(&request(f.org_group, who).reply(&api).await, StatusCode::OK),
                expect("org", 5, None, reason, manage, false)
            );
        }
        for (group, who) in [
            (f.group, "outsider"),
            (f.group, "foreign"),
            (f.personal, "member"),
            (f.personal, "outsider"),
            (f.personal, "foreign"),
            (f.org_group, "foreign"),
        ] {
            let hidden = request(group, who).reply(&api).await;
            let absent = request(99_999, who).reply(&api).await;
            assert_eq!(
                body(&hidden, StatusCode::NOT_FOUND),
                json!({"audience":null})
            );
            assert_eq!(hidden.body(), absent.body());
            assert_eq!(hidden.status(), absent.status());
        }
        assert_eq!(
            request(f.group, "missing").reply(&api).await.status(),
            StatusCode::UNAUTHORIZED
        );
        f.db.create_session("audience-expired", f.member, 1)
            .await
            .unwrap();
        assert_eq!(
            request(f.group, "expired").reply(&api).await.status(),
            StatusCode::UNAUTHORIZED
        );
        // The same encrypted reply envelope as other scoped reads.
        use base64::{engine::general_purpose::STANDARD as B64, Engine};
        let key = p256::SecretKey::random(&mut rand::thread_rng());
        let epk = B64.encode(key.public_key().to_sec1_bytes());
        let sealed = request(f.group, "member")
            .header("x-cortex-epk", &epk)
            .reply(&api)
            .await;
        assert_eq!(sealed.status(), StatusCode::OK);
        assert_eq!(sealed.headers()["cache-control"], "no-store");
        let envelope: crypto::Envelope = serde_json::from_slice(sealed.body()).unwrap();
        let opened = crypto::keys().open(&epk, &envelope).unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&opened).unwrap(),
            expect("group", 4, Some(3), "shared_group_member", false, true)
        );
        // The current manager follows the actual group ownership field, not
        // the viewer's previous role or a stale client membership badge.
        assert!(f
            .db
            .transfer_group_owner(f.group, f.owner, f.member)
            .await
            .unwrap());
        assert_eq!(
            body(&request(f.group, "owner").reply(&api).await, StatusCode::OK),
            expect("group", 4, Some(3), "shared_group_member", false, true)
        );
        assert_eq!(
            body(
                &request(f.group, "member").reply(&api).await,
                StatusCode::OK
            ),
            expect("group", 4, Some(3), "shared_group_owner", true, false)
        );
    }

    #[tokio::test]
    async fn audience_changes_with_actual_membership_account_assignment_and_session() {
        let f = fixture().await;
        let api = super::super::routes(f.db.clone(), Default::default(), Default::default(), None)
            .recover(crate::auth::handle_rejection);
        assert!(f.db.is_group_member(f.group, f.member).await.unwrap());
        assert!(f
            .db
            .get_session_user("audience-member", super::super::now_secs())
            .await
            .unwrap()
            .is_some());
        assert_eq!(
            request(f.group, "member").reply(&api).await.status(),
            StatusCode::OK
        );
        f.db.remove_group_member(f.group, f.member).await.unwrap();
        assert_eq!(
            body(
                &request(f.group, "member").reply(&api).await,
                StatusCode::NOT_FOUND
            ),
            json!({"audience":null})
        );
        assert_eq!(
            body(&request(f.group, "owner").reply(&api).await, StatusCode::OK),
            expect("group", 3, Some(2), "shared_group_owner", true, false)
        );
        // An enrolled administrator's row affects explicit count only;
        // their organization role remains independent access.
        f.db.remove_group_member(f.group, f.admin).await.unwrap();
        assert_eq!(
            body(&request(f.group, "admin").reply(&api).await, StatusCode::OK),
            expect("group", 3, Some(1), "organization_admin", true, false)
        );
        assert!(f
            .db
            .get_session_user("audience-other-admin", super::super::now_secs())
            .await
            .unwrap()
            .is_some());
        // Demotion removes this un-enrolled administrator's bypass, even
        // though the account retains ordinary organization-wide access.
        f.db.admin_update_user(f.other_admin, None, None, Some("user"), None, None)
            .await
            .unwrap();
        f.db.create_session(
            "audience-demoted",
            f.other_admin,
            super::super::now_secs() + 3600,
        )
        .await
        .unwrap();
        assert_eq!(
            body(
                &request(f.group, "demoted").reply(&api).await,
                StatusCode::NOT_FOUND
            ),
            json!({"audience":null})
        );
        assert_eq!(
            body(
                &request(f.org_group, "demoted").reply(&api).await,
                StatusCode::OK
            ),
            expect("org", 5, None, "organization_member", false, false)
        );
        f.db.admin_update_user(
            f.other_admin,
            None,
            None,
            None,
            Some(Some(f.other_org)),
            None,
        )
        .await
        .unwrap();
        assert!(!request(f.group, "other-admin")
            .reply(&api)
            .await
            .status()
            .is_success());
        assert_eq!(
            body(&request(f.group, "owner").reply(&api).await, StatusCode::OK),
            expect("group", 2, Some(1), "shared_group_owner", true, false)
        );
        assert_eq!(
            body(
                &request(f.personal, "owner").reply(&api).await,
                StatusCode::OK
            ),
            expect("personal", 2, None, "personal_owner", true, false)
        );
        assert_eq!(
            body(
                &request(f.org_group, "outsider").reply(&api).await,
                StatusCode::OK
            ),
            expect("org", 4, None, "organization_member", false, false)
        );
        f.db.delete_session("audience-owner").await.unwrap();
        assert_eq!(
            request(f.group, "owner").reply(&api).await.status(),
            StatusCode::UNAUTHORIZED
        );
    }

    #[tokio::test]
    async fn queued_audience_read_cannot_reuse_identity_or_membership_from_before_restore() {
        let f = fixture().await;
        let api = super::super::routes(f.db.clone(), Default::default(), Default::default(), None)
            .recover(crate::auth::handle_rejection);
        let snapshot = f.db.export_snapshot().await.unwrap();
        let mut tables: Vec<(String, Vec<Value>)> = Database::MIGRATE_TABLES
            .iter()
            .map(|table| {
                (
                    table.to_string(),
                    snapshot[*table].as_array().unwrap().clone(),
                )
            })
            .collect();
        tables
            .iter_mut()
            .find(|(name, _)| name == "group_member")
            .unwrap()
            .1
            .retain(|row| row["group_id"] != f.group || row["user_id"] != f.member);
        assert!(f.db.is_group_member(f.group, f.member).await.unwrap());
        assert!(f
            .db
            .get_session_user("audience-member", super::super::now_secs())
            .await
            .unwrap()
            .is_some());
        let gate = crate::access_gate().write().await;
        let waiting = request(f.group, "member").reply(&api);
        tokio::pin!(waiting);
        assert!(futures::poll!(&mut waiting).is_pending());
        f.db.import_replace_all(&tables).await.unwrap();
        drop(gate);
        assert_eq!(waiting.await.status(), StatusCode::UNAUTHORIZED);
        f.db.create_session(
            "audience-new-member",
            f.member,
            super::super::now_secs() + 3600,
        )
        .await
        .unwrap();
        f.db.create_session(
            "audience-new-owner",
            f.owner,
            super::super::now_secs() + 3600,
        )
        .await
        .unwrap();
        assert_eq!(
            body(
                &request(f.group, "new-member").reply(&api).await,
                StatusCode::NOT_FOUND
            ),
            json!({"audience":null})
        );
        assert_eq!(
            body(
                &request(f.group, "new-owner").reply(&api).await,
                StatusCode::OK
            ),
            expect("group", 3, Some(2), "shared_group_owner", true, false)
        );
    }
}
