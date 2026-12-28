//! Revisioned collaborative saves. Authorization is part of the final SQLite
//! UPDATE, not an earlier cookie/cache lookup that could go stale in a queue.
use super::Database;
use anyhow::Result;

#[derive(sqlx::FromRow, Debug)]
pub(crate) struct SaveTarget {
    pub actor: i64,
    pub actor_org: Option<i64>,
    pub role: String,
    pub workspace: i64,
    pub group_id: i64,
    pub owner_org: i64,
    pub doc_id: String,
    pub kind: String,
    pub size: i64,
    pub revision: Option<i64>,
}

impl SaveTarget {
    pub(crate) fn same_resource(&self, rhs: &Self) -> bool {
        self.actor == rhs.actor && self.actor_org == rhs.actor_org && self.role == rhs.role
            && self.workspace == rhs.workspace && self.group_id == rhs.group_id
            && self.owner_org == rhs.owner_org && self.doc_id == rhs.doc_id && self.kind == rhs.kind
    }
}

// Matches the workspace visibility rule (root, same-org admin, or access to
// org/personal/shared group). Only metadata is selected, never document bytes.
// SQLite wall time is evaluated in the statement itself, including at commit.
const TARGET: &str = r#"SELECT u.id AS actor,u.org_id AS actor_org,u.role,
    f.workspace_id AS workspace,w.group_id,g.org_id AS owner_org,f.doc_id,f.kind,
    COALESCE(b.size,LENGTH(b.data),0) AS size,b.revision
    FROM file f JOIN workspace w ON w.id=f.workspace_id JOIN groups g ON g.id=w.group_id
    JOIN session s ON s.token_digest=?1 AND s.expires_at>CAST(strftime('%s','now') AS INTEGER)
    JOIN users u ON u.id=s.user_id LEFT JOIN file_blob b ON b.file_id=f.id
    WHERE f.id=?2 AND (u.role='root' OR (u.org_id=g.org_id AND
       (u.role='admin' OR g.scope='org' OR (g.scope='personal' AND g.created_by=u.id)
        OR (g.scope='group' AND EXISTS(SELECT 1 FROM group_member m
                                       WHERE m.group_id=g.id AND m.user_id=u.id)))))"#;

impl Database {
    pub(crate) async fn blob_save_target(&self, token: &str, file_id: i64) -> Result<Option<SaveTarget>> {
        Ok(sqlx::query_as(TARGET).bind(crate::auth::session_token_digest(token)).bind(file_id).fetch_optional(&self.pool).await?)
    }

    /// The caller holds the workspace read gate and its quota reservation.
    /// An external object may be left unreferenced by a conflict, as before.
    pub(crate) async fn save_scoped_blob(
        &self, token: &str, file_id: i64, admitted: &SaveTarget, expected: i64, bytes: &[u8],
    ) -> Result<Option<i64>> {
        let _objects = self.lock_blob_publication().await;
        let (inline, key, size) = self.place_for(Some(admitted.owner_org), bytes).await?;
        let sql = format!("WITH target AS ({TARGET}) UPDATE file_blob
            SET data=?3,storage_key=?4,size=?5,revision=revision+1
            WHERE file_id=?2 AND revision=?6 AND EXISTS (
                SELECT 1 FROM target t WHERE t.actor=?7 AND t.actor_org IS ?8 AND t.role=?9
                AND t.workspace=?10 AND t.group_id=?11 AND t.owner_org=?12
                AND t.doc_id=?13 AND t.kind='binary') RETURNING revision");
        Ok(sqlx::query_scalar(&sql)
            .bind(crate::auth::session_token_digest(token)).bind(file_id).bind(inline).bind(key).bind(size).bind(expected)
            .bind(admitted.actor).bind(admitted.actor_org).bind(&admitted.role)
            .bind(admitted.workspace).bind(admitted.group_id).bind(admitted.owner_org)
            .bind(&admitted.doc_id).fetch_optional(&self.pool).await?)
    }
}
