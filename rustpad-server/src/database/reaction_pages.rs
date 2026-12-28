//! Opt-in bounded reaction projections. Legacy clients continue to receive
//! every value. Pagination counts distinct values, not rows or users.
use super::{Database, ReactionView, MAX_DISTINCT_REACTIONS};
use anyhow::{bail, Result};
use serde::Serialize;
use sqlx::{QueryBuilder, Sqlite};
use std::collections::HashMap;

#[derive(Clone, Copy)]
pub(crate) enum ReactionScope {
    Group { group: i64, org: i64 },
    Dm { org: i64, actor: i64, peer: i64 },
}

#[derive(Default, Debug, Serialize)]
pub(crate) struct ReactionSlice {
    pub reactions: Vec<ReactionView>,
    pub reaction_overflow: i64,
    pub reaction_next_offset: Option<i64>,
}

// Same BINARY value order for live, history and follow-up pages. Scope joins
// prevent an identically numbered message in another kind or conversation
// from contributing even if an internal caller supplies an incorrect ID.
pub(super) fn page_query(
    scope: ReactionScope,
    viewer: i64,
    ids: &[i64],
    offset: i64,
) -> Result<QueryBuilder<'static, Sqlite>> {
    if ids.is_empty() || ids.len() > 300 || !(0..=i64::MAX-MAX_DISTINCT_REACTIONS).contains(&offset) {
        bail!("invalid reaction page");
    }
    let mut q = QueryBuilder::new("WITH tallies AS (
        SELECT r.msg_id AS message_id,r.emoji,COUNT(*) AS tally,MAX(CASE WHEN r.user_id=");
    q.push_bind(viewer).push(" THEN 1 ELSE 0 END) AS mine FROM reaction r ");
    match scope {
        ReactionScope::Group { group, org } => {
            q.push("JOIN message m ON m.id=r.msg_id WHERE r.kind='ws' AND m.group_id=")
                .push_bind(group).push(" AND m.org_id=").push_bind(org);
        }
        ReactionScope::Dm { org, actor, peer } => {
            q.push("JOIN dm d ON d.id=r.msg_id WHERE r.kind='dm' AND d.org_id=")
                .push_bind(org).push(" AND ((d.sender_id=").push_bind(actor)
                .push(" AND d.recipient_id=").push_bind(peer)
                .push(") OR (d.sender_id=").push_bind(peer)
                .push(" AND d.recipient_id=").push_bind(actor).push("))");
        }
    }
    q.push(" AND r.msg_id IN (");
    {
        let mut list = q.separated(",");
        for id in ids { list.push_bind(*id); }
        list.push_unseparated(")");
    }
    q.push(" GROUP BY r.msg_id,r.emoji), ranked AS (
        SELECT message_id,emoji,tally,mine,
            ROW_NUMBER() OVER(PARTITION BY message_id ORDER BY emoji COLLATE BINARY) AS position,
            COUNT(*) OVER(PARTITION BY message_id) AS total
        FROM tallies)
        SELECT message_id,emoji,tally,mine,position,total FROM ranked WHERE position>")
        .push_bind(offset).push(" AND position<=")
        .push_bind(offset+MAX_DISTINCT_REACTIONS)
        .push(" ORDER BY message_id,position");
    Ok(q)
}

pub(super) type PageRow = (i64, String, i64, i64, i64, i64);

pub(super) fn slices(rows: Vec<PageRow>) -> HashMap<i64, ReactionSlice> {
    let mut result = HashMap::<i64, ReactionSlice>::new();
    for (id,emoji,count,mine,position,total) in rows {
        let entry=result.entry(id).or_default();
        entry.reactions.push(ReactionView { emoji, count, mine:mine!=0 });
        entry.reaction_overflow=total-position;
        entry.reaction_next_offset=(position<total).then_some(position);
    }
    result
}

impl Database {
    pub(crate) async fn bounded_reaction_pages(
        &self,
        scope: ReactionScope,
        viewer: i64,
        ids: &[i64],
        offset: i64,
    ) -> Result<HashMap<i64, ReactionSlice>> {
        if ids.is_empty() { return Ok(HashMap::new()); }
        let rows: Vec<PageRow> = page_query(scope,viewer,ids,offset)?
            .build_query_as().persistent(false).fetch_all(&self.pool).await?;
        Ok(slices(rows))
    }
}
