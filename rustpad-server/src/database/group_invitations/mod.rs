//! Optional offers of ordinary group membership to an existing account.
//! Never creates accounts, publishes discovery metadata or sends messages.
use super::Database;
use anyhow::Result;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::SqliteConnection;
use std::sync::OnceLock;

#[derive(Deserialize)]
#[serde(tag="action", rename_all="snake_case", deny_unknown_fields)]
pub(crate) enum Action {
    Issue { group_id: i64, recipient_id: i64 },
    Outbox { group_id: i64 },
    Revoke { group_id: i64, id: String },
    Inbox,
    Accept { id: String },
    Decline { id: String },
}

impl Action {
    pub(crate) fn is_read(&self) -> bool { matches!(self, Self::Inbox | Self::Outbox { .. }) }
}

pub(crate) enum Outcome { Ok(Value), Created(Value), Unauthorized, Missing, Unavailable }

#[derive(sqlx::FromRow, Serialize)]
struct Incoming { id: String, group_name: String, created_at: i64, expires_at: i64 }
#[derive(sqlx::FromRow, Serialize)]
struct Outgoing { id: String, recipient: i64, created_at: i64, expires_at: i64 }

fn random_id() -> String {
    let mut bytes=[0_u8;32]; rand::thread_rng().fill_bytes(&mut bytes);
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}
fn boot() -> &'static str { static ID: OnceLock<String> = OnceLock::new(); ID.get_or_init(random_id) }
fn valid_id(s: &str) -> bool { s.len()==64 && s.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c)) }

async fn audit(c: &mut SqliteConnection, org: i64, actor: i64, action: &str, group: i64) -> Result<()> {
    sqlx::query("INSERT INTO audit(org_id,user_id,action,detail,created_at)
        SELECT ?,?,?,?,CAST(strftime('%s','now') AS INTEGER)
        WHERE NOT EXISTS(SELECT 1 FROM app_setting WHERE key='audit_enabled' AND value='0')")
        .bind(org).bind(actor).bind(action).bind(format!("group_id={group}")).execute(c).await?;
    Ok(())
}

impl Database {
    pub(crate) async fn group_invitation(&self,cookie: &str,action: Action) -> Result<Outcome> {
        // Match the established order: scope gate (route), account/cache
        // barrier, DB transaction. No nested call re-enters either lock.
        let read = action.is_read();
        let _read = if read { Some(self.auth.restore.read().await) } else { None };
        let _write = if read { None } else { Some(self.auth.restore.write().await) };
        let mut tx=self.pool.begin().await?;
        let Some(actor)=sqlx::query_scalar::<_,i64>("SELECT u.id FROM session s JOIN users u ON u.id=s.user_id
            WHERE s.token_digest=? AND s.expires_at>CAST(strftime('%s','now') AS INTEGER)")
            .bind(crate::auth::session_token_digest(cookie)).fetch_optional(&mut tx).await? else { return Ok(Outcome::Unauthorized); };
        let manager_group=match &action {
            Action::Issue{group_id,..}|Action::Outbox{group_id}|Action::Revoke{group_id,..}=>Some(*group_id), _=>None,
        };
        let org=if let Some(group)=manager_group {
            let found=sqlx::query_scalar::<_,i64>("SELECT org_id FROM group_invitation_manager WHERE group_id=? AND manager=?")
                .bind(group).bind(actor).fetch_optional(&mut tx).await?;
            let Some(org)=found else { return Ok(Outcome::Missing); }; Some(org)
        } else { None };
        let result=match action {
            Action::Issue{group_id,recipient_id}=>{
                // Remove only expired/invalidated generations; no other
                // current manager's offer can be displaced by a duplicate.
                sqlx::query("DELETE FROM group_invitation WHERE (group_id=? OR recipient=?) AND
                    (boot_id<>? OR expires_at<=CAST(strftime('%s','now') AS INTEGER))")
                    .bind(group_id).bind(recipient_id).bind(boot()).execute(&mut tx).await?;
                let id=random_id();
                let n=sqlx::query(include_str!("issue.sql")).bind(&id).bind(boot()).bind(group_id)
                    .bind(recipient_id).bind(crate::auth::session_token_digest(cookie)).execute(&mut tx).await?.rows_affected();
                if n!=1 { return Ok(Outcome::Unavailable); }
                audit(&mut tx,org.unwrap(),actor,"group_invitation_issued",group_id).await?;
                Outcome::Created(json!({"id":id}))
            }
            Action::Outbox{group_id}=>{
                let rows=sqlx::query_as::<_,Outgoing>(include_str!("outbox.sql")).bind(crate::auth::session_token_digest(cookie))
                    .bind(group_id).bind(boot()).fetch_all(&mut tx).await?;
                Outcome::Ok(json!({"invitations":rows}))
            }
            Action::Revoke{group_id,id}=>{
                if !valid_id(&id) { return Ok(Outcome::Missing); }
                let gone=sqlx::query_scalar::<_,i64>(include_str!("revoke.sql")).bind(id).bind(group_id)
                    .bind(boot()).bind(crate::auth::session_token_digest(cookie)).fetch_optional(&mut tx).await?;
                if gone.is_none() { return Ok(Outcome::Missing); }
                audit(&mut tx,org.unwrap(),actor,"group_invitation_revoked",group_id).await?;
                Outcome::Ok(json!({"ok":true}))
            }
            Action::Inbox=>{
                let rows=sqlx::query_as::<_,Incoming>(include_str!("inbox.sql")).bind(crate::auth::session_token_digest(cookie)).bind(boot())
                    .fetch_all(&mut tx).await?;
                Outcome::Ok(json!({"invitations":rows}))
            }
            action @ (Action::Accept{..}|Action::Decline{..})=>{
                let (id,accept)=match action { Action::Accept{id}=>(id,true),Action::Decline{id}=>(id,false),_=>unreachable!() };
                if !valid_id(&id) { return Ok(Outcome::Missing); }
                let Some((group,org))=sqlx::query_as::<_,(i64,i64)>(
                    "SELECT group_id,org_id FROM group_invitation_current WHERE id=? AND boot_id=? AND recipient=?")
                    .bind(&id).bind(boot()).bind(actor).fetch_optional(&mut tx).await? else { return Ok(Outcome::Missing); };
                let sql=if accept {
                    // Before the first SQL that changes membership. A cancelled
                    // future or failed audit leaves the next lookup cold.
                    self.auth.members.remove(&(group,actor));
                    include_str!("accept.sql")
                } else { include_str!("consume.sql") };
                if sqlx::query_as::<_,(i64,i64)>(sql).bind(&id).bind(boot()).bind(crate::auth::session_token_digest(cookie))
                    .fetch_optional(&mut tx).await?.is_none() { return Ok(Outcome::Missing); }
                audit(&mut tx,org,actor,if accept {"group_invitation_accepted"} else {"group_invitation_declined"},group).await?;
                Outcome::Ok(json!({"ok":true}))
            }
        };
        tx.commit().await?;
        Ok(result)
    }
}
