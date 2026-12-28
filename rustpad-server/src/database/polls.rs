use super::{ChatMessage, Database};
use anyhow::{bail, Result};
use futures::TryStreamExt;
use serde::Serialize;
use sqlx::{Sqlite, Transaction};
use std::collections::HashMap;

#[derive(Debug, Serialize)]
pub struct PollOption {
    pub position: i64,
    pub label: String,
    pub votes: i64,
}

#[derive(Debug, Default, Serialize)]
pub struct PollView {
    pub options: Vec<PollOption>,
    pub my_choice: Option<i64>,
}

impl Database {
    /// Insert one ordinary chat message and every immutable option atomically.
    /// Authorization belongs to the caller under the access gate; validation
    /// is repeated here so no other caller can create a partial poll.
    pub(crate) async fn create_group_poll(
        &self,
        group_id: i64,
        user_id: i64,
        question: &str,
        options: &[String],
        now: i64,
    ) -> Result<i64> {
        if !valid_poll(question, options) {
            bail!("invalid poll");
        }
        let mut tx = self.pool.begin().await?;
        let result = sqlx::query(
            "INSERT INTO message (group_id,org_id,user_id,body,created_at)
             VALUES (?1,(SELECT org_id FROM groups WHERE id=?1),?2,?3,?4)",
        )
        .bind(group_id)
        .bind(user_id)
        .bind(question)
        .bind(now)
        .execute(&mut tx)
        .await?;
        let id = result.last_insert_rowid();
        for (index, label) in options.iter().enumerate() {
            sqlx::query(
                "INSERT INTO group_poll_option (message_id,position,label) VALUES (?1,?2,?3)",
            )
            .bind(id)
            .bind(index as i64 + 1)
            .bind(label)
            .execute(&mut tx)
            .await?;
        }
        tx.commit().await?;
        Ok(id)
    }

    /// An explicit vote/revote is idempotent and bound to the requested group.
    pub(crate) async fn vote_group_poll(
        &self,
        group_id: i64,
        message_id: i64,
        voter_id: i64,
        position: i64,
    ) -> Result<bool> {
        let result = sqlx::query(
            "INSERT INTO group_poll_vote (message_id,user_id,position)
             SELECT o.message_id,?3,o.position
             FROM group_poll_option o JOIN message m ON m.id=o.message_id
             WHERE m.group_id=?1 AND o.message_id=?2 AND o.position=?4
             ON CONFLICT (message_id,user_id) DO UPDATE SET position=excluded.position",
        )
        .bind(group_id)
        .bind(message_id)
        .bind(voter_id)
        .bind(position)
        .execute(&self.pool)
        .await?;
        Ok(result.rows_affected() == 1)
    }

    /// Withdraw only the caller's own choice from a poll in this group.
    /// A repeated withdrawal succeeds if the poll still belongs to the group.
    pub(crate) async fn withdraw_group_poll_vote(
        &self,
        group_id: i64,
        message_id: i64,
        voter_id: i64,
    ) -> Result<bool> {
        let result = sqlx::query(
            "DELETE FROM group_poll_vote
             WHERE message_id=?2 AND user_id=?3 AND EXISTS(
               SELECT 1 FROM group_poll_option o JOIN message m ON m.id=o.message_id
               WHERE m.group_id=?1 AND o.message_id=?2
             )",
        )
        .bind(group_id)
        .bind(message_id)
        .bind(voter_id)
        .execute(&self.pool)
        .await?;
        if result.rows_affected() != 0 {
            return Ok(true);
        }
        // No row may simply mean an already-cleared vote. Distinguish the
        // current scoped poll from an ordinary message or another group.
        let exists: i64 = sqlx::query_scalar(
            "SELECT EXISTS(
               SELECT 1 FROM group_poll_option o JOIN message m ON m.id=o.message_id
               WHERE m.group_id=?1 AND o.message_id=?2
             )",
        )
        .bind(group_id)
        .bind(message_id)
        .fetch_one(&self.pool)
        .await?;
        Ok(exists != 0)
    }

    /// Read messages and poll aggregates in one snapshot. Only aggregate
    /// counts and the requesting viewer's own choice leave this module.
    pub(crate) async fn list_messages_with_polls(
        &self,
        group_id: i64,
        viewer_id: i64,
        limit: i64,
    ) -> Result<(Vec<ChatMessage>, HashMap<i64, PollView>)> {
        let mut tx = self.pool.begin().await?;
        // Use the group's tenant for live attribution, not a former
        // member's current organization or any inconsistent legacy row.
        let mut messages: Vec<ChatMessage> = sqlx::query_as(
            "SELECT m.id,m.body,
                    CASE WHEN u.org_id=g.org_id OR u.role='root' THEN u.name ELSE 'Former member' END AS author,
                    CASE WHEN u.org_id=g.org_id OR u.role='root' THEN u.email ELSE '' END AS email,
                    m.created_at,m.edited_at,p.id AS reply_to
             FROM message m JOIN groups g ON g.id=m.group_id AND g.org_id=m.org_id
             JOIN users u ON u.id=m.user_id
             LEFT JOIN group_message_reply r ON r.message_id=m.id
             LEFT JOIN message p ON p.id=r.parent_id AND p.id<m.id
               AND p.group_id=m.group_id AND p.org_id=m.org_id
             WHERE m.group_id=?1 ORDER BY m.id DESC LIMIT ?2",
        )
        .bind(group_id)
        .bind(limit)
        .fetch_all(&mut tx)
        .await?;
        let rows: Vec<(i64, i64, String, i64, i64)> = sqlx::query_as(
            "SELECT o.message_id,o.position,o.label,COUNT(v.user_id),
                    MAX(CASE WHEN v.user_id=?2 THEN 1 ELSE 0 END)
             FROM group_poll_option o LEFT JOIN group_poll_vote v
               ON v.message_id=o.message_id AND v.position=o.position
             WHERE o.message_id IN
               (SELECT m.id FROM message m JOIN groups g ON g.id=m.group_id AND g.org_id=m.org_id
                WHERE m.group_id=?1 ORDER BY m.id DESC LIMIT ?3)
             GROUP BY o.message_id,o.position,o.label ORDER BY o.message_id,o.position",
        )
        .bind(group_id)
        .bind(viewer_id)
        .bind(limit)
        .fetch_all(&mut tx)
        .await?;
        tx.rollback().await?;
        let mut polls = HashMap::<i64, PollView>::new();
        for (id, position, label, votes, mine) in rows {
            let poll = polls.entry(id).or_default();
            poll.options.push(PollOption {
                position,
                label,
                votes,
            });
            if mine == 1 {
                poll.my_choice = Some(position);
            }
        }
        messages.reverse();
        Ok((messages, polls))
    }
}

/// Validate the exact restored question and labels, not just SQLite's
/// byte limits and ASCII NOCASE constraint. The restore transaction still
/// owns the rows here. Stream one poll at a time to keep temporary memory
/// bounded independently of how many polls an archive contains.
pub(super) async fn validate_restored_poll_text(tx: &mut Transaction<'_, Sqlite>) -> Result<()> {
    let mut rows = sqlx::query_as::<_, (i64, String, i64, String)>(
        "SELECT m.id,m.body,o.position,o.label
         FROM group_poll_option o JOIN message m ON m.id=o.message_id
         ORDER BY m.id,o.position",
    )
    .fetch(&mut **tx);
    let mut current = None;
    let mut question = String::new();
    let mut options = Vec::with_capacity(6);
    while let Some((id, body, position, label)) = rows.try_next().await? {
        if current != Some(id) {
            if current.is_some() && !valid_poll(&question, &options) {
                bail!("export has invalid poll text or duplicate options");
            }
            current = Some(id);
            question = body;
            options.clear();
        }
        if options.len() >= 6 || position != options.len() as i64 + 1 {
            bail!("export has invalid poll option positions");
        }
        options.push(label);
    }
    if current.is_some() && !valid_poll(&question, &options) {
        bail!("export has invalid poll text or duplicate options");
    }
    Ok(())
}

pub(crate) fn valid_poll(question: &str, options: &[String]) -> bool {
    let bounded = |value: &str, max: usize| {
        !value.is_empty()
            && value.trim() == value
            && value.len() <= max
            && !value.chars().any(char::is_control)
    };
    if !bounded(question, 500) || !(2..=6).contains(&options.len()) {
        return false;
    }
    let mut seen = std::collections::HashSet::new();
    options
        .iter()
        .all(|label| bounded(label, 160) && seen.insert(label.to_lowercase()))
}

#[cfg(test)]
mod live_privacy_tests {
    use super::*;
    use serde_json::Value;
    use warp::{http::StatusCode, Filter};

    #[tokio::test]
    async fn live_group_chat_does_not_reveal_former_member_current_foreign_profile() {
        let file = tempfile::NamedTempFile::new().unwrap();
        let db = Database::new(&format!("sqlite://{}", file.path().display()))
            .await
            .unwrap();
        let org = db.create_org("Team", "team", 1).await.unwrap().id;
        let other = db.create_org("Other", "other", 1).await.unwrap().id;
        let mut ids = Vec::new();
        for (name, role, org_id) in [
            ("member", "user", Some(org)),
            ("viewer", "user", Some(org)),
            ("former", "user", Some(org)),
            ("owner", "root", None),
        ] {
            db.create_user_if_absent(name, name, "fixture", role, org_id)
                .await
                .unwrap();
            ids.push(db.get_user_by_email(name).await.unwrap().unwrap().id);
        }
        let group = db
            .create_group(org, "Shared", ids[0], 1, "group")
            .await
            .unwrap()
            .id;
        db.add_group_member(group, ids[1], "member").await.unwrap();
        db.add_group_member(group, ids[2], "member").await.unwrap();
        db.create_message(group, ids[0], "Member message", 1)
            .await
            .unwrap();
        db.create_message(group, ids[2], "Former message", 1)
            .await
            .unwrap();
        db.create_message(group, ids[3], "Owner message", 1)
            .await
            .unwrap();
        let poll = db
            .create_group_poll(group, ids[2], "Old poll", &["A".into(), "B".into()], 2)
            .await
            .unwrap();
        assert!(db.vote_group_poll(group, poll, ids[1], 1).await.unwrap());
        sqlx::query("UPDATE users SET org_id=?1,name='Foreign current name',email='foreign-current-profile' WHERE id=?2")
            .bind(other).bind(ids[2]).execute(db.write()).await.unwrap();

        // A malformed legacy row must not become the group's latest preview
        // or displace valid rows from the fixed-size live message page.
        let wrong = sqlx::query("INSERT INTO message(group_id,org_id,user_id,body,created_at) VALUES (?1,?2,?3,'Incorrect tenant',9)")
            .bind(group).bind(other).bind(ids[2]).execute(db.write()).await.unwrap().last_insert_rowid();
        assert_eq!(
            db.toggle_reaction("ws", wrong, ids[2], "✖", (group, other, ids[2]))
                .await.unwrap(),
            crate::database::ReactionToggle::Changed,
        );
        db.create_session("live-privacy-viewer", ids[1], i64::MAX)
            .await
            .unwrap();

        let api =
            crate::workspace::routes(db.clone(), Default::default(), Default::default(), None)
                .recover(crate::auth::handle_rejection);
        let response = warp::test::request()
            .method("GET")
            .path(&format!("/chat?group_id={group}"))
            .header("cookie", "authpad_session=live-privacy-viewer")
            .reply(&api)
            .await;
        assert_eq!(response.status(), StatusCode::OK);
        let value: Value = serde_json::from_slice(response.body()).unwrap();
        let messages = value["messages"].as_array().unwrap();
        assert_eq!(messages.len(), 4);
        let get = |body: &str| messages.iter().find(|m| m["body"] == body).unwrap();
        assert_eq!(get("Member message")["email"], "member");
        assert_eq!(get("Owner message")["email"], "owner");
        assert_eq!(get("Former message")["author"], "Former member");
        assert_eq!(get("Former message")["email"], "");
        assert_eq!(get("Old poll")["author"], "Former member");
        assert_eq!(get("Old poll")["email"], "");
        assert_eq!(get("Old poll")["poll"]["my_choice"], 1);
        let text = String::from_utf8(response.body().to_vec()).unwrap();
        assert!(!text.contains("Foreign current name"));
        assert!(!text.contains("foreign-current-profile"));
        assert!(!text.contains("Incorrect tenant"));

        let rows = db.list_messages(group, 10).await.unwrap();
        assert_eq!(rows.len(), 4);
        assert_eq!(rows[1].author, "Former member");
        assert!(rows[1].email.is_empty());
        assert_eq!(db.group_last_msg(group).await.unwrap().unwrap().0, poll);
        assert_eq!(db.group_unread_count(group, ids[1], 0).await.unwrap(), 4);
        // Even a mistakenly supplied legacy message ID is excluded by the
        // authorized group/tenant projection, not only by the page's IDs.
        let mut projection_ids = rows.clone();
        let mut malformed = rows[0].clone();
        malformed.id = wrong;
        projection_ids.push(malformed);
        assert!(!db
            .reactions_for_group(group, org, ids[1], &projection_ids)
            .await
            .unwrap()
            .contains_key(&wrong));
    }
}
