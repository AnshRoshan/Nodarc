//! Stable, bounded history pages. Chat live reads remain independent.
//! Conversation and metadata queries share a single read-only snapshot.

use super::{
    polls::{PollOption, PollView},
    reaction_pages::{self, ReactionScope, ReactionSlice},
    ChatMessage, Database, ReactionView, MAX_DISTINCT_REACTIONS,
};
use anyhow::{bail, Result};
use serde::Serialize;
use sqlx::{QueryBuilder, Sqlite, Transaction};
use std::collections::HashMap;

const DEFAULT_PAGE: i64 = 50;
const MAX_PAGE: i64 = 100;

#[derive(Debug, Clone, Copy)]
pub(crate) struct HistoryRequest {
    // Use an inclusive maximum so the existing (group_id,id) and
    // (org_id,sender_id,recipient_id,id) indexes can serve the ID range
    // without an OR-based optional predicate.
    upper_id: i64,
    limit: i64,
    bounded_reactions: bool,
}

impl HistoryRequest {
    pub(crate) fn new(before_id: Option<i64>, limit: Option<i64>) -> Option<Self> {
        let upper_id = match before_id {
            Some(id) if id > 0 => id - 1,
            Some(_) => return None,
            None => i64::MAX,
        };
        let limit = limit.unwrap_or(DEFAULT_PAGE);
        if !(1..=MAX_PAGE).contains(&limit) {
            return None;
        }
        Some(Self { upper_id, limit, bounded_reactions: false })
    }

    pub(crate) fn with_bounded_reactions(mut self, bounded: bool) -> Self {
        self.bounded_reactions = bounded;
        self
    }

    fn lookahead(self) -> i64 {
        self.limit + 1
    }
}

#[derive(Debug, Serialize)]
pub(crate) struct HistoryMessage {
    #[serde(flatten)]
    pub message: ChatMessage,
    pub reactions: Vec<ReactionView>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reaction_overflow: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reaction_next_offset: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub poll: Option<PollView>,
}

#[derive(Debug, Serialize)]
pub(crate) struct HistoryPage {
    pub messages: Vec<HistoryMessage>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reaction_limit: Option<i64>,
    pub has_more: bool,
    /// Exclusive for the next request; an ID bound, not a lookup of a message
    /// which might have been deleted or belong to a different conversation.
    pub next_before_id: Option<i64>,
}

impl Database {
    /// Caller must authorize this group and its organization under the access
    /// gate. The bound org also excludes malformed legacy cross-tenant rows.
    pub(crate) async fn group_history(
        &self,
        group_id: i64,
        org_id: i64,
        viewer: i64,
        request: HistoryRequest,
    ) -> Result<HistoryPage> {
        let mut tx = self.pool.begin().await?;
        // Preserve the old message body, but don't disclose a former member's
        // current profile from another organization while browsing history.
        let rows: Vec<ChatMessage> = sqlx::query_as(
            "SELECT m.id,m.body,
                    CASE WHEN u.org_id=?2 OR u.role='root' THEN u.name ELSE 'Former member' END AS author,
                    CASE WHEN u.org_id=?2 OR u.role='root' THEN u.email ELSE '' END AS email,
                    m.created_at,m.edited_at,p.id AS reply_to
             FROM message m JOIN users u ON u.id=m.user_id
             LEFT JOIN group_message_reply r ON r.message_id=m.id
             LEFT JOIN message p ON p.id=r.parent_id AND p.id<m.id
               AND p.group_id=m.group_id AND p.org_id=m.org_id
             WHERE m.group_id=?1 AND m.org_id=?2 AND m.id>0 AND m.id<=?3
             ORDER BY m.id DESC LIMIT ?4",
        )
        .bind(group_id)
        .bind(org_id)
        .bind(request.upper_id)
        .bind(request.lookahead())
        .fetch_all(&mut tx)
        .await?;
        let page = finish_page(&mut tx, rows, request, ReactionScope::Group { group: group_id, org: org_id }, viewer).await?;
        tx.rollback().await?;
        Ok(page)
    }

    /// The actor is always one participant; there is no arbitrary sender or
    /// recipient selector. The caller has verified the peer/org scope.
    pub(crate) async fn dm_history(
        &self,
        org_id: i64,
        actor: i64,
        peer: i64,
        request: HistoryRequest,
    ) -> Result<HistoryPage> {
        if actor == peer {
            bail!("history requires a distinct peer");
        }
        let mut tx = self.pool.begin().await?;
        // Each direction uses idx_dm_pair to collect at most limit+1 rows
        // before merging in memory inside SQLite. No large org-wide sort.
        let rows: Vec<ChatMessage> = sqlx::query_as(
            "WITH outgoing AS (
                 SELECT id,body,sender_id,created_at,edited_at FROM dm
                 WHERE org_id=?1 AND sender_id=?2 AND recipient_id=?3 AND id>0 AND id<=?4
                 ORDER BY id DESC LIMIT ?5
             ), incoming AS (
                 SELECT id,body,sender_id,created_at,edited_at FROM dm
                 WHERE org_id=?1 AND sender_id=?3 AND recipient_id=?2 AND id>0 AND id<=?4
                 ORDER BY id DESC LIMIT ?5
             )
             SELECT d.id,d.body,u.name AS author,u.email AS email,d.created_at,d.edited_at,p.id AS reply_to
             FROM (SELECT * FROM outgoing UNION ALL SELECT * FROM incoming) d
             JOIN users u ON u.id=d.sender_id
             LEFT JOIN dm_message_reply r ON r.message_id=d.id
             LEFT JOIN dm p ON p.id=r.parent_id AND p.id<d.id AND p.org_id=?1
               AND ((p.sender_id=?2 AND p.recipient_id=?3)
                 OR (p.sender_id=?3 AND p.recipient_id=?2))
             ORDER BY d.id DESC LIMIT ?5",
        )
        .bind(org_id)
        .bind(actor)
        .bind(peer)
        .bind(request.upper_id)
        .bind(request.lookahead())
        .fetch_all(&mut tx)
        .await?;
        let page = finish_page(&mut tx, rows, request, ReactionScope::Dm { org: org_id, actor, peer }, actor).await?;
        tx.rollback().await?;
        Ok(page)
    }
}

async fn finish_page(
    tx: &mut Transaction<'_, Sqlite>,
    mut rows: Vec<ChatMessage>,
    request: HistoryRequest,
    scope: ReactionScope,
    viewer: i64,
) -> Result<HistoryPage> {
    let has_more = rows.len() > request.limit as usize;
    rows.truncate(request.limit as usize);
    let next_before_id = if has_more {
        rows.last().map(|m| m.id)
    } else {
        None
    };
    rows.reverse();
    let ids: Vec<i64> = rows.iter().map(|m| m.id).collect();
    let kind = match scope { ReactionScope::Group { .. } => "ws", ReactionScope::Dm { .. } => "dm" };
    let mut bounded: HashMap<i64, ReactionSlice> = HashMap::new();
    let mut reactions = if request.bounded_reactions {
        if !ids.is_empty() {
            let rows: Vec<reaction_pages::PageRow> = reaction_pages::page_query(scope,viewer,&ids,0)?
                .build_query_as().persistent(false).fetch_all(&mut **tx).await?;
            bounded = reaction_pages::slices(rows);
        }
        HashMap::new()
    } else {
        page_reactions(tx, kind, viewer, &ids).await?
    };
    let mut polls = if kind == "ws" {
        page_polls(tx, viewer, &ids).await?
    } else {
        HashMap::new()
    };
    let messages = rows
        .into_iter()
        .map(|message| {
            let slice = bounded.remove(&message.id).unwrap_or_default();
            HistoryMessage {
                reactions: if request.bounded_reactions { slice.reactions } else { reactions.remove(&message.id).unwrap_or_default() },
                reaction_overflow: request.bounded_reactions.then_some(slice.reaction_overflow),
                reaction_next_offset: slice.reaction_next_offset,
                poll: polls.remove(&message.id),
                message,
            }
        })
        .collect();
    Ok(HistoryPage {
        messages,
        reaction_limit: request.bounded_reactions.then_some(MAX_DISTINCT_REACTIONS),
        has_more,
        next_before_id,
    })
}

// IDs below come only from the already authorized and truncated page. Group
// vs DM reaction IDs can overlap, so always constrain the reaction kind.
async fn page_reactions(
    tx: &mut Transaction<'_, Sqlite>,
    kind: &'static str,
    viewer: i64,
    ids: &[i64],
) -> Result<HashMap<i64, Vec<ReactionView>>> {
    let mut out = HashMap::<i64, Vec<ReactionView>>::new();
    if ids.is_empty() {
        return Ok(out);
    }
    let mut query =
        QueryBuilder::<Sqlite>::new("SELECT msg_id,emoji,COUNT(*),MAX(CASE WHEN user_id=");
    query
        .push_bind(viewer)
        .push(" THEN 1 ELSE 0 END) FROM reaction WHERE kind=")
        .push_bind(kind)
        .push(" AND msg_id IN (");
    {
        let mut list = query.separated(",");
        for id in ids {
            list.push_bind(*id);
        }
    }
    query.push(") GROUP BY msg_id,emoji ORDER BY msg_id,MIN(rowid)");
    let rows: Vec<(i64, String, i64, i64)> = query.build_query_as().fetch_all(&mut **tx).await?;
    for (id, emoji, count, mine) in rows {
        out.entry(id).or_default().push(ReactionView {
            emoji,
            count,
            mine: mine == 1,
        });
    }
    Ok(out)
}

async fn page_polls(
    tx: &mut Transaction<'_, Sqlite>,
    viewer: i64,
    ids: &[i64],
) -> Result<HashMap<i64, PollView>> {
    let mut out = HashMap::<i64, PollView>::new();
    if ids.is_empty() {
        return Ok(out);
    }
    let mut query = QueryBuilder::<Sqlite>::new(
        "SELECT o.message_id,o.position,o.label,COUNT(v.user_id),MAX(CASE WHEN v.user_id=",
    );
    query.push_bind(viewer).push(
        " THEN 1 ELSE 0 END) FROM group_poll_option o LEFT JOIN group_poll_vote v
          ON o.message_id=v.message_id AND o.position=v.position WHERE o.message_id IN (",
    );
    {
        let mut list = query.separated(",");
        for id in ids {
            list.push_bind(*id);
        }
    }
    query.push(") GROUP BY o.message_id,o.position,o.label ORDER BY o.message_id,o.position");
    let rows: Vec<(i64, i64, String, i64, i64)> =
        query.build_query_as().fetch_all(&mut **tx).await?;
    for (id, position, label, votes, mine) in rows {
        let poll = out.entry(id).or_default();
        poll.options.push(PollOption {
            position,
            label,
            votes,
        });
        if mine == 1 {
            poll.my_choice = Some(position);
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chat_history_cursor_is_exclusive_and_page_size_bounded() {
        let latest = HistoryRequest::new(None, None).unwrap();
        assert_eq!(latest.upper_id, i64::MAX);
        assert_eq!(latest.limit, 50);
        assert_eq!(latest.lookahead(), 51);
        let older = HistoryRequest::new(Some(42), Some(100)).unwrap();
        assert_eq!(older.upper_id, 41);
        assert_eq!(older.lookahead(), 101);
        assert_eq!(HistoryRequest::new(Some(1), Some(1)).unwrap().upper_id, 0);
        assert!(HistoryRequest::new(Some(0), None).is_none());
        assert!(HistoryRequest::new(Some(-1), None).is_none());
        assert!(HistoryRequest::new(None, Some(0)).is_none());
        assert!(HistoryRequest::new(None, Some(101)).is_none());
    }
}
