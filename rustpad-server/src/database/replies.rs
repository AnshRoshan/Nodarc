//! Atomic ordinary human message + immutable, same-conversation parent link.
//! The stored child contains only its own body; no copied source content.

use super::Database;
use anyhow::{bail, Result};
use serde_json::Value;

pub(crate) fn valid_reply_body(body: &str, parent_id: i64) -> bool {
    parent_id > 0 && !body.is_empty() && body.len() <= 8000 && body.trim() == body
}

/// Portable links contain exactly two integer IDs. SQLite affinity must not
/// turn malformed strings/booleans or a missing ID into a valid association.
pub(crate) fn valid_reply_rows(rows: &[Value]) -> bool {
    rows.iter().all(|row| {
        let Some(object) = row.as_object() else {
            return false;
        };
        let (Some(message), Some(parent)) = (
            object.get("message_id").and_then(Value::as_i64),
            object.get("parent_id").and_then(Value::as_i64),
        ) else {
            return false;
        };
        object.len() == 2 && parent > 0 && parent < message
    })
}

impl Database {
    /// Caller freshly authorizes the group under the access gate. The
    /// conditional insertion rechecks the exact parent's group and tenant
    /// under the same database write transaction as the child and link.
    pub(crate) async fn create_group_reply(
        &self,
        group_id: i64,
        org_id: i64,
        actor: i64,
        parent_id: i64,
        body: &str,
        now: i64,
    ) -> Result<Option<i64>> {
        if !valid_reply_body(body, parent_id) {
            bail!("invalid reply");
        }
        let mut tx = self.pool.begin().await?;
        let result = sqlx::query(
            "INSERT INTO message(group_id,org_id,user_id,body,created_at)
             SELECT g.id,g.org_id,?3,?5,?6
             FROM message p JOIN groups g ON g.id=p.group_id AND g.org_id=p.org_id
             WHERE g.id=?1 AND g.org_id=?2 AND p.id=?4",
        )
        .bind(group_id)
        .bind(org_id)
        .bind(actor)
        .bind(parent_id)
        .bind(body)
        .bind(now)
        .execute(&mut tx)
        .await?;
        if result.rows_affected() == 0 {
            tx.rollback().await?;
            return Ok(None);
        }
        let id = result.last_insert_rowid();
        sqlx::query("INSERT INTO group_message_reply(message_id,parent_id) VALUES (?1,?2)")
            .bind(id)
            .bind(parent_id)
            .execute(&mut tx)
            .await?;
        tx.commit().await?;
        Ok(Some(id))
    }

    /// Caller authorizes the exact actor/peer/org. Neither participant can
    /// use a group/other-pair ID as the parent (message ID spaces overlap).
    pub(crate) async fn create_dm_reply(
        &self,
        org_id: i64,
        actor: i64,
        peer: i64,
        parent_id: i64,
        body: &str,
        now: i64,
    ) -> Result<Option<i64>> {
        if actor == peer || !valid_reply_body(body, parent_id) {
            bail!("invalid direct reply");
        }
        let mut tx = self.pool.begin().await?;
        let result = sqlx::query(
            "INSERT INTO dm(org_id,sender_id,recipient_id,body,created_at)
             SELECT ?1,?2,?3,?5,?6
             FROM dm p JOIN org o ON o.id=p.org_id
             WHERE p.org_id=?1 AND p.id=?4
               AND ((p.sender_id=?2 AND p.recipient_id=?3)
                 OR (p.sender_id=?3 AND p.recipient_id=?2))",
        )
        .bind(org_id)
        .bind(actor)
        .bind(peer)
        .bind(parent_id)
        .bind(body)
        .bind(now)
        .execute(&mut tx)
        .await?;
        if result.rows_affected() == 0 {
            tx.rollback().await?;
            return Ok(None);
        }
        let id = result.last_insert_rowid();
        sqlx::query("INSERT INTO dm_message_reply(message_id,parent_id) VALUES (?1,?2)")
            .bind(id)
            .bind(parent_id)
            .execute(&mut tx)
            .await?;
        tx.commit().await?;
        Ok(Some(id))
    }
}
