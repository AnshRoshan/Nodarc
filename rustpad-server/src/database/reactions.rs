//! Atomic chat-reaction admission and scoped page aggregation.
use super::{ChatMessage, Database, ReactionView};
use anyhow::{bail, Result};
use sqlx::{QueryBuilder, Sqlite};
use std::collections::HashMap;

/// Maximum number of different newly introduced reactions on one message.
/// Existing values, including imported/legacy sets over this limit, remain
/// available to add/remove until their last reacting person removes them.
pub(crate) const MAX_DISTINCT_REACTIONS: i64 = 32;

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum ReactionToggle {
    Changed,
    LimitReached,
    MessageGone,
}

impl Database {
    /// `context` is the exact message tuple authorized by the caller while
    /// holding the access gate: group/org/author or sender/org/recipient.
    /// Recheck it as part of the write, because message deletion can also
    /// happen while other chat requests hold the shared access gate.
    pub(crate) async fn toggle_reaction(
        &self,
        kind: &str,
        msg_id: i64,
        user_id: i64,
        emoji: &str,
        context: (i64, i64, i64),
    ) -> Result<ReactionToggle> {
        let (delete, exists) = match kind {
            "ws" => (
                "DELETE FROM reaction WHERE kind=?1 AND msg_id=?2 AND user_id=?3 AND emoji=?4 \
                 AND EXISTS(SELECT 1 FROM message WHERE id=?2 AND group_id=?5 AND org_id=?6 AND user_id=?7)",
                "SELECT EXISTS(SELECT 1 FROM message WHERE id=?1 AND group_id=?2 AND org_id=?3 AND user_id=?4)",
            ),
            "dm" => (
                "DELETE FROM reaction WHERE kind=?1 AND msg_id=?2 AND user_id=?3 AND emoji=?4 \
                 AND EXISTS(SELECT 1 FROM dm WHERE id=?2 AND sender_id=?5 AND org_id=?6 AND recipient_id=?7)",
                "SELECT EXISTS(SELECT 1 FROM dm WHERE id=?1 AND sender_id=?2 AND org_id=?3 AND recipient_id=?4)",
            ),
            _ => bail!("invalid reaction kind"),
        };
        let mut tx = self.pool.begin().await?;
        // First statement is a write, even when zero rows match. SQLite
        // serializes the delete/check/insert against every other writer.
        // Never perform the count in a separate read-only transaction.
        let removed = sqlx::query(delete)
            .bind(kind)
            .bind(msg_id)
            .bind(user_id)
            .bind(emoji)
            .bind(context.0)
            .bind(context.1)
            .bind(context.2)
            .execute(&mut tx)
            .await?;
        if removed.rows_affected() != 0 {
            tx.commit().await?;
            return Ok(ReactionToggle::Changed);
        }
        let message_exists: i64 = sqlx::query_scalar(exists)
            .bind(msg_id)
            .bind(context.0)
            .bind(context.1)
            .bind(context.2)
            .fetch_one(&mut tx)
            .await?;
        if message_exists == 0 {
            tx.rollback().await?;
            return Ok(ReactionToggle::MessageGone);
        }
        // Adding another vote for an existing emoji doesn't grow the set.
        // Do this before the budget test so legacy oversized sets still work.
        let already_present: i64 = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM reaction WHERE kind=? AND msg_id=? AND emoji=?)",
        )
        .bind(kind)
        .bind(msg_id)
        .bind(emoji)
        .fetch_one(&mut tx)
        .await?;
        if already_present == 0 {
            let distinct: i64 = sqlx::query_scalar(
                "SELECT COUNT(*) FROM (SELECT DISTINCT emoji FROM reaction WHERE kind=? AND msg_id=? LIMIT ?)",
            )
            .bind(kind)
            .bind(msg_id)
            .bind(MAX_DISTINCT_REACTIONS)
            .fetch_one(&mut tx)
            .await?;
            if distinct >= MAX_DISTINCT_REACTIONS {
                tx.rollback().await?;
                return Ok(ReactionToggle::LimitReached);
            }
        }
        sqlx::query("INSERT INTO reaction (kind,msg_id,user_id,emoji) VALUES (?,?,?,?)")
            .bind(kind)
            .bind(msg_id)
            .bind(user_id)
            .bind(emoji)
            .execute(&mut tx)
            .await?;
        tx.commit().await?;
        Ok(ReactionToggle::Changed)
    }

    /// Return the tallies only for messages in this authorized group page,
    /// not every reaction on every historical message in the group.
    pub(crate) async fn reactions_for_group(
        &self,
        group_id: i64,
        org_id: i64,
        me: i64,
        messages: &[ChatMessage],
    ) -> Result<HashMap<i64, Vec<ReactionView>>> {
        let mut q = projection(me);
        q.push(
            " FROM reaction r JOIN message m ON m.id=r.msg_id \
                WHERE r.kind='ws' AND m.group_id=",
        )
        .push_bind(group_id)
        .push(" AND m.org_id=")
        .push_bind(org_id);
        self.reaction_page(q, messages).await
    }

    /// Return the tallies only for the authorized 1:1 conversation page.
    pub(crate) async fn reactions_for_dm(
        &self,
        org_id: i64,
        a: i64,
        b: i64,
        me: i64,
        messages: &[ChatMessage],
    ) -> Result<HashMap<i64, Vec<ReactionView>>> {
        let mut q = projection(me);
        q.push(
            " FROM reaction r JOIN dm d ON d.id=r.msg_id \
                WHERE r.kind='dm' AND d.org_id=",
        )
        .push_bind(org_id)
        .push(" AND ((d.sender_id=")
        .push_bind(a)
        .push(" AND d.recipient_id=")
        .push_bind(b)
        .push(") OR (d.sender_id=")
        .push_bind(b)
        .push(" AND d.recipient_id=")
        .push_bind(a)
        .push("))");
        self.reaction_page(q, messages).await
    }

    async fn reaction_page(
        &self,
        mut q: QueryBuilder<'_, Sqlite>,
        messages: &[ChatMessage],
    ) -> Result<HashMap<i64, Vec<ReactionView>>> {
        if messages.is_empty() {
            return Ok(HashMap::new());
        }
        // The live chat page is currently at most 300 messages; refuse an
        // accidental unbounded internal use rather than silently truncate.
        if messages.len() > 300 {
            bail!("reaction projection exceeds message page size");
        }
        q.push(" AND r.msg_id IN (");
        {
            let mut ids = q.separated(",");
            for message in messages {
                ids.push_bind(message.id);
            }
            ids.push_unseparated(")");
        }
        q.push(" GROUP BY r.msg_id,r.emoji ORDER BY r.msg_id,r.emoji COLLATE BINARY");
        let rows: Vec<(i64, String, i64, i64)> = q
            .build_query_as()
            .persistent(false)
            .fetch_all(&self.pool)
            .await?;
        let mut result: HashMap<i64, Vec<ReactionView>> = HashMap::new();
        for (message, emoji, count, mine) in rows {
            result.entry(message).or_default().push(ReactionView {
                emoji,
                count,
                mine: mine != 0,
            });
        }
        Ok(result)
    }
}

fn projection(me: i64) -> QueryBuilder<'static, Sqlite> {
    let mut q = QueryBuilder::new("SELECT r.msg_id,r.emoji,COUNT(*),MAX(CASE WHEN r.user_id=");
    q.push_bind(me).push(" THEN 1 ELSE 0 END)");
    q
}
