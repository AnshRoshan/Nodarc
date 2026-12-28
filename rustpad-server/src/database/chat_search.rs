//! Bounded literal search over one authorized human conversation.
//! No search index, stored queries, read markers or reaction/user lists.

use super::Database;
use anyhow::{bail, Result};
use serde::Serialize;

const SCAN_LIMIT: usize = 300;
const MAX_BODY_BYTES: i64 = 8000;
const DEFAULT_HITS: i64 = 20;
const MAX_HITS: i64 = 50;
const MAX_QUERY_CHARS: usize = 128;
const CONTEXT_CHARS: usize = 64;

#[derive(Debug)]
pub(crate) struct SearchRequest {
    folded_query: String,
    upper_id: i64,
    limit: usize,
}

impl SearchRequest {
    pub(crate) fn new(query: &str, before_id: Option<i64>, limit: Option<i64>) -> Option<Self> {
        if query.chars().any(char::is_control) {
            return None;
        }
        let query = query.trim();
        if !(1..=MAX_QUERY_CHARS).contains(&query.chars().count()) {
            return None;
        }
        let upper_id = match before_id {
            Some(id) if id > 0 => id - 1,
            Some(_) => return None,
            None => i64::MAX,
        };
        let limit = limit.unwrap_or(DEFAULT_HITS);
        if !(1..=MAX_HITS).contains(&limit) {
            return None;
        }
        Some(Self {
            folded_query: fold(query),
            upper_id,
            limit: limit as usize,
        })
    }
}

// A literal lowercase substring, not wildcard SQL, stemming, normalization,
// or a locale-specific/full Unicode case-folding implementation.
fn fold(value: &str) -> String {
    value.chars().flat_map(char::to_lowercase).collect()
}

#[derive(sqlx::FromRow)]
struct SearchRow {
    id: i64,
    body: Vec<u8>,
    body_truncated: i64,
    author: String,
    created_at: i64,
    edited_at: Option<i64>,
}

#[derive(Debug, Serialize)]
struct SearchHit {
    id: i64,
    author: String,
    created_at: i64,
    edited_at: Option<i64>,
    excerpt: String,
    excerpt_before: bool,
    excerpt_after: bool,
}

#[derive(Debug, Serialize)]
pub(crate) struct SearchPage {
    results: Vec<SearchHit>,
    searched_messages: usize,
    /// More candidate messages exist; they may or may not contain matches.
    has_more: bool,
    next_before_id: Option<i64>,
}

impl Database {
    /// Caller authorizes the group and current org while holding access_gate.
    pub(crate) async fn group_message_search(
        &self,
        group_id: i64,
        org_id: i64,
        request: SearchRequest,
    ) -> Result<SearchPage> {
        // Literal, Unicode-aware matching happens only on the bounded results
        // from this indexed scope. The body prefix guards malformed legacy
        // archive rows that exceed the current 8000-byte message limit.
        let rows = sqlx::query_as(
            "SELECT m.id,substr(CAST(m.body AS BLOB),1,?5) AS body,
                    length(CAST(m.body AS BLOB))>?5 AS body_truncated,
                    CASE WHEN u.org_id=?2 OR u.role='root' THEN substr(u.name,1,160) ELSE 'Former member' END AS author,
                    m.created_at,m.edited_at
             FROM message m INDEXED BY idx_message_group JOIN users u ON u.id=m.user_id
             WHERE m.group_id=?1 AND m.org_id=?2 AND m.id>0 AND m.id<=?3
             ORDER BY m.id DESC LIMIT ?4",
        )
        .bind(group_id)
        .bind(org_id)
        .bind(request.upper_id)
        .bind((SCAN_LIMIT + 1) as i64)
        .bind(MAX_BODY_BYTES)
        .fetch_all(&self.pool)
        .await?;
        Ok(search_page(rows, &request))
    }

    /// The actor is necessarily one endpoint of the pair.
    pub(crate) async fn dm_message_search(
        &self,
        org_id: i64,
        actor: i64,
        peer: i64,
        request: SearchRequest,
    ) -> Result<SearchPage> {
        if actor == peer {
            bail!("message search requires a distinct peer");
        }
        // Two small indexed ID ranges, merged before reading bodies. No
        // organization-wide sort or substring scan; only this actor's pair.
        let rows = sqlx::query_as(
            "WITH outgoing AS (
                 SELECT id FROM dm INDEXED BY idx_dm_pair
                 WHERE org_id=?1 AND sender_id=?2 AND recipient_id=?3 AND id>0 AND id<=?4
                 ORDER BY id DESC LIMIT ?5
             ), incoming AS (
                 SELECT id FROM dm INDEXED BY idx_dm_pair
                 WHERE org_id=?1 AND sender_id=?3 AND recipient_id=?2 AND id>0 AND id<=?4
                 ORDER BY id DESC LIMIT ?5
             ), candidates AS (
                 SELECT id FROM (SELECT * FROM outgoing UNION ALL SELECT * FROM incoming)
                 ORDER BY id DESC LIMIT ?5
             )
             SELECT d.id,substr(CAST(d.body AS BLOB),1,?6) AS body,
                    length(CAST(d.body AS BLOB))>?6 AS body_truncated,
                    CASE WHEN u.org_id=?1 OR u.role='root' THEN substr(u.name,1,160) ELSE 'Former member' END AS author,
                    d.created_at,d.edited_at
             FROM candidates c JOIN dm d ON d.id=c.id
             JOIN users u ON u.id=d.sender_id
             ORDER BY d.id DESC",
        )
        .bind(org_id)
        .bind(actor)
        .bind(peer)
        .bind(request.upper_id)
        .bind((SCAN_LIMIT + 1) as i64)
        .bind(MAX_BODY_BYTES)
        .fetch_all(&self.pool)
        .await?;
        Ok(search_page(rows, &request))
    }
}

fn search_page(rows: Vec<SearchRow>, request: &SearchRequest) -> SearchPage {
    let fetched = rows.len();
    let mut results = Vec::new();
    let mut searched_messages = 0;
    let mut last_id = None;
    for row in rows.into_iter().take(SCAN_LIMIT) {
        // Advance across examined rows, even when none match. Do not skip
        // unexamined rows when the result count fills before the scan cap.
        searched_messages += 1;
        last_id = Some(row.id);
        if let Some((excerpt, before, after)) = excerpt(&row, &request.folded_query) {
            results.push(SearchHit {
                id: row.id,
                author: row.author,
                created_at: row.created_at,
                edited_at: row.edited_at,
                excerpt,
                excerpt_before: before,
                excerpt_after: after,
            });
            if results.len() == request.limit {
                break;
            }
        }
    }
    let has_more = fetched > searched_messages;
    SearchPage {
        results,
        searched_messages,
        has_more,
        next_before_id: if has_more { last_id } else { None },
    }
}

fn excerpt(row: &SearchRow, folded_query: &str) -> Option<(String, bool, bool)> {
    let clipped = row.body_truncated != 0;
    let body = match std::str::from_utf8(&row.body) {
        Ok(body) => body,
        // The bounded byte prefix may end inside a Unicode scalar; keep its
        // valid prefix only. Do not replace malformed imported data with text
        // that never appeared in the message.
        Err(error) if clipped && error.error_len().is_none() => {
            std::str::from_utf8(&row.body[..error.valid_up_to()]).ok()?
        }
        Err(_) => return None,
    };
    let original: Vec<char> = body.chars().collect();
    let mut folded = String::new();
    let mut source_indices = Vec::new();
    // Lowercase may expand a scalar (İ -> i + U+0307). Map folded scalars
    // back to original positions so excerpts never split Unicode text.
    for (index, c) in original.iter().enumerate() {
        for lower in c.to_lowercase() {
            folded.push(lower);
            source_indices.push(index);
        }
    }
    let byte_start = folded.find(folded_query)?;
    let folded_start = folded[..byte_start].chars().count();
    let folded_len = folded_query.chars().count();
    let first = *source_indices.get(folded_start)?;
    let last = *source_indices.get(folded_start + folded_len - 1)?;
    let start = first.saturating_sub(CONTEXT_CHARS);
    let end = (last + 1 + CONTEXT_CHARS).min(original.len());
    Some((
        original[start..end].iter().collect(),
        start != 0,
        end != original.len() || clipped,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(id: i64, body: &str) -> SearchRow {
        SearchRow {
            id,
            body: body.as_bytes().to_vec(),
            body_truncated: 0,
            author: "Member".into(),
            created_at: 1,
            edited_at: None,
        }
    }

    #[test]
    fn query_and_cursor_bounds() {
        let request = SearchRequest::new("  İ_%  ", None, None).unwrap();
        assert_eq!(request.folded_query, "i\u{307}_%");
        assert_eq!(request.upper_id, i64::MAX);
        assert_eq!(request.limit, 20);
        assert_eq!(
            SearchRequest::new("查", Some(17), Some(1))
                .unwrap()
                .upper_id,
            16
        );
        for term in ["", "  ", "a\u{0}b", "a\nb"] {
            assert!(SearchRequest::new(term, None, None).is_none());
        }
        assert!(SearchRequest::new(&"x".repeat(129), None, None).is_none());
        assert!(SearchRequest::new("x", Some(0), None).is_none());
        assert!(SearchRequest::new("x", Some(-1), None).is_none());
        assert!(SearchRequest::new("x", None, Some(0)).is_none());
        assert!(SearchRequest::new("x", None, Some(51)).is_none());
    }

    #[test]
    fn excerpts_are_literal_bounded_and_unicode_safe() {
        let body = format!("{}İST_%Ä{}", "前".repeat(100), "後".repeat(100));
        let original = row(1, &body);
        let (text, before, after) = excerpt(&original, &fold("i\u{307}st_%ä")).unwrap();
        assert_eq!(
            text,
            format!("{}İST_%Ä{}", "前".repeat(64), "後".repeat(64))
        );
        assert!(before && after);
        assert!(excerpt(&row(1, "test123"), &fold("test%")).is_none());
        let (text, before, after) = excerpt(&row(1, "HELLO"), &fold("hello")).unwrap();
        assert_eq!((text.as_str(), before, after), ("HELLO", false, false));

        let mut partial = row(1, "needle");
        partial.body.extend_from_slice(&[0xe4, 0xb8]);
        partial.body_truncated = 1;
        assert_eq!(
            excerpt(&partial, "needle").unwrap(),
            ("needle".into(), false, true)
        );
        partial.body_truncated = 0;
        assert!(excerpt(&partial, "needle").is_none());
    }

    #[test]
    fn search_page_progresses_on_empty_windows_and_full_results() {
        let request = SearchRequest::new("hit", None, Some(2)).unwrap();
        let page = search_page(
            vec![row(5, "skip"), row(4, "HIT"), row(3, "hit"), row(2, "hit")],
            &request,
        );
        assert_eq!(
            page.results.iter().map(|hit| hit.id).collect::<Vec<_>>(),
            vec![4, 3]
        );
        assert_eq!(page.searched_messages, 3);
        assert!(page.has_more);
        assert_eq!(page.next_before_id, Some(3));

        let empty = search_page(
            (1..=301).rev().map(|id| row(id, "skip")).collect(),
            &request,
        );
        assert!(empty.results.is_empty());
        assert_eq!(empty.searched_messages, 300);
        assert!(empty.has_more);
        assert_eq!(empty.next_before_id, Some(2));

        let final_page = search_page(vec![row(1, "hit")], &request);
        assert_eq!(final_page.results[0].id, 1);
        assert!(!final_page.has_more);
        assert_eq!(final_page.next_before_id, None);
    }
}
