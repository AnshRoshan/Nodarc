//! What a single-mode install stores, pinned by content.
//!
//! `CORTEX_ORG_DBS` unset is the default, and the promise that default makes is
//! that nothing about where content lives changes at all. So this runs a fixed
//! script against a fresh database and fingerprints everything it wrote — the
//! schema of every table and every row of every table, in rowid order — then
//! compares it against the value the same script produced in the code that had no
//! per-organization routing. Anything that changes what an install which never
//! set the flag stores fails here: content that went missing, a size that stopped
//! being measured, a column that appeared, a row nobody asked for.
//!
//! The fingerprint is of the *content*, not of the database file, because the
//! file is not a function of the data: `PRAGMA optimize` fills a statistics table
//! from a random sample of rows, and sqlx records how long each migration took.
//! Those two are excluded; everything else is compared exactly. The one
//! intentional non-additive change, migration 45, pins the new session table
//! independently while retaining the historical fingerprints for all other
//! objects and data. Migration 46 appends one default-empty column to groups;
//! its exact DDL, column shape and empty values are checked independently,
//! and only that suffix/column is removed from the historical projections.
//! Migration 47 adds optional group view reports; its exact additive objects
//! are independently pinned and the normal storage script leaves them empty.

use anyhow::Result;
use rustpad_server::{
    database::{Database, ImportedFile, PersistedDocument},
    databases::Databases,
};
use sha2::{Digest, Sha256};
use tempfile::NamedTempFile;

/// The fingerprint [`script`] leaves behind, taken from the code before content
/// was routed per organization.
///
/// Re-recorded once, when the fingerprint started normalising the schema text:
/// `sqlx::migrate!` embeds each migration exactly as the checkout holds it, so a
/// CRLF working tree stored a `CREATE TABLE` carrying a `\r` per line and an LF
/// one did not. The two values differed (`1ee336a…` against `ba1c12d…`) while
/// every row and every table matched, which is the signature of a canary
/// measuring line endings rather than stored data. Both trees now agree on the
/// value below, so it says what an install stores, not which checkout ran it.
///
/// Re-recorded again for organization data keys, and the reason is measured rather
/// than assumed: with this one table removed from the hash the script reproduces
/// the previous value exactly, so the whole difference is a `CREATE TABLE` that a
/// default install leaves empty. That is true because `BLOB_BACKEND` is unset here
/// — an inline install stores bytes in rows, has nothing to seal, and must not mint
/// a key it would only misreport. Sealing therefore changes what a *filesystem
/// object store* holds, which this test does not claim to cover.
const BEFORE_ROUTING: &str = "eab70ba465436312c90fec8865db9e0b14916c70596fc424833fa13ef5b18f31";

/// Intentional additive migration 39. The complete canary now includes two
/// new, empty-by-default tables and their indexes/revocation triggers. Keep
/// the historical pin above too: excluding *only* those seven explicit DDL
/// objects must reproduce every legacy schema object and data row exactly.
const WITH_AGENT_TRANSPORT: &str =
    "a6ae510a973336c189b6a834cdd6549fb8d694df05eb67fde349529365a2b479";
const AGENT_SCHEMA: &[(&str, &str)] = &[
    ("table", "group_agent_bridge"),
    ("table", "group_agent_turn"),
    ("index", "group_agent_bridge_expiry"),
    ("index", "group_agent_turn_expiry"),
    ("trigger", "group_agent_member_removed"),
    ("trigger", "group_agent_user_scope_changed"),
    ("trigger", "group_agent_group_scope_changed"),
];

// Intentional additive poll migration 40. Pin the poll-only partition
// independently, retaining exact pre-poll legacy and agent fingerprints.
const POLL_PARTITION: &str =
    "94b679bfb41f6d10bebbd238e43e8a35dc23f6c1b4b0224b92281b6e109a134a";
const POLL_SCHEMA: &[(&str, &str)] = &[
    ("table", "group_poll_option"),
    ("table", "group_poll_vote"),
    ("index", "group_poll_vote_option"),
    ("trigger", "group_poll_voter_scope_changed"),
];
// Intentional additive account invitation migration 41. Pin only these exact
// objects, independently retaining every pre-invitation fingerprint.
const INVITATION_PARTITION: &str =
    "8861bb8538d5a1d136088296736b7cda299a6127dd547316d79f9a6b1fcabcb0";
const INVITATION_SCHEMA: &[(&str, &str)] = &[
    ("table", "org_invitation"),
    ("index", "org_invitation_org_expiry"),
    ("index", "org_invitation_expiry"),
    ("trigger", "org_invitation_issuer_scope_changed"),
    ("trigger", "org_invitation_username_taken_after_insert"),
    ("trigger", "org_invitation_username_taken_after_update"),
];
// Intentional additive native message reply migration 42; pin only its
// schema objects so every previously measured projection stays unchanged.
const REPLY_PARTITION: &str =
    "91a405f9e17262b9c511838451c5b7022bb3a6e8940698840b5a53a94a0909e9";
const REPLY_SCHEMA: &[(&str, &str)] = &[
    ("index", "dm_message_reply_parent"),
    ("index", "group_message_reply_parent"),
    ("table", "dm_message_reply"),
    ("table", "group_message_reply"),
    ("trigger", "dm_message_reply_immutable"),
    ("trigger", "dm_message_reply_same_scope"),
    ("trigger", "group_message_reply_immutable"),
    ("trigger", "group_message_reply_same_scope"),
];
// Migration 43 is additive and empty by default. Check its partition
// independently instead of re-recording any previous storage fingerprint.
const PIN_PARTITION: &str = "8c968d923e0fa210258da75396e7212e7e8b44aaaa32a09818a9bbb6936645b2";
const PIN_SCHEMA: &[(&str, &str)] = &[
    ("table", "group_message_pin"),
    ("index", "group_message_pin_list"),
    ("trigger", "group_message_pin_scope_capacity"),
    ("trigger", "group_message_pin_immutable"),
    ("trigger", "group_message_pin_message_moved"),
    ("trigger", "group_message_pin_group_changed"),
];
fn pin_schema_object(kind: &str, name: &str) -> bool {
    PIN_SCHEMA.iter().any(|&(k, n)| kind == k && name == n)
}

// Migration 47 adds optional group view sharing and reports. Pin only the
// exact new schema objects and empty-by-default data; do not re-record legacy.
const VIEW_PARTITION: &str = "7fb3b57bc3dcf61528e15519b88a3ea1c056527876f814fb0f0b7ed63662a4f1";
const VIEW_SCHEMA: &[(&str, &str)] = &[
    ("table", "group_view_sharing"),
    ("table", "group_message_view"),
    ("index", "group_message_view_viewer"),
    ("trigger", "group_message_view_scope"),
    ("trigger", "group_message_view_member_left"),
    ("trigger", "group_message_view_member_moved"),
    ("trigger", "group_message_view_account_changed"),
    ("trigger", "group_message_view_group_changed"),
    ("trigger", "group_message_view_message_moved"),
];
fn view_schema_object(kind: &str, name: &str) -> bool {
    VIEW_SCHEMA.iter().any(|&(k, n)| k == kind && n == name)
}

// Only the transient existing-account group invitation objects belong here;
// keep every historical storage fingerprint independently pinned.
const GROUP_INVITE_PARTITION: &str = "26e116859da8fdb9aee3beacc8106d972ed0ab74025ca5d468f16f129cc8cacd";
const GROUP_INVITE_SCHEMA: &[(&str, &str)] = &[
    ("index", "group_invitation_expiry"),
    ("index", "group_invitation_issuer"),
    ("index", "group_invitation_recipient"),
    ("table", "group_invitation"),
    ("trigger", "group_invitation_account_scope"),
    ("trigger", "group_invitation_group_scope"),
    ("trigger", "group_invitation_member_added"),
    ("trigger", "group_invitation_member_reassigned"),
    ("trigger", "group_invitation_member_removed"),
    ("view", "group_invitation_current"),
    ("view", "group_invitation_manager"),
];
fn group_invite_object(kind: &str, name: &str) -> bool {
    GROUP_INVITE_SCHEMA.iter().any(|&(k, n)| k == kind && n == name)
}

// Migration 45 replaces the session table, invalidating raw bearer tokens.
// The expiry index is unchanged. Keep both historical hashes by using the
// original migration-2 table DDL for those projections only; all actual
// session DDL and rows are pinned independently below. The script never logs
// anyone in, so both old and new schemas must have zero session rows.
const LEGACY_SESSION_DDL: &str = "CREATE TABLE session(\n    token TEXT PRIMARY KEY,\n    user_id INTEGER NOT NULL REFERENCES users(id),\n    expires_at INTEGER NOT NULL\n)";
const SESSION_DIGEST_PARTITION: &str =
    "6deace757d4e8d3d8beb2dac610bed1b556b3a950fbb51465d8460d7da471d64";
const SESSION_SCHEMA: &[(&str, &str)] = &[
    ("table", "session"),
    ("index", "idx_session_expires"),
];
fn session_schema_object(kind: &str, name: &str) -> bool {
    SESSION_SCHEMA.iter().any(|&(k, n)| k == kind && n == name)
}

// Migration 46 changes an existing table instead of adding a new one.
// SQLite appends this exact suffix at the old closing parenthesis. Remove
// only the verified addition when reproducing the historical hashes; any
// other DDL change is still part of those hashes, including the old groups
// declaration. The complete projection keeps the actual schema and column.
const GROUP_PURPOSE_DDL_SUFFIX: &str = ", purpose TEXT NOT NULL DEFAULT ''\n    CHECK (length(CAST(purpose AS BLOB)) <= 280\n        AND (scope IN ('org','group') OR purpose = '')))";

fn pre_purpose_group_ddl(ddl: &str) -> String {
    let prefix = ddl.strip_suffix(GROUP_PURPOSE_DDL_SUFFIX)
        .expect("migration 46 must append only the exact bounded, default-empty purpose declaration");
    format!("{prefix})")
}

fn reply_schema_object(kind: &str, name: &str) -> bool {
    REPLY_SCHEMA.iter().any(|&(k,n)| kind == k && name == n)
}

fn invitation_schema_object(kind: &str,name: &str) -> bool {
    INVITATION_SCHEMA.iter().any(|&(k,n)| kind == k && name == n)
}

fn poll_schema_object(kind: &str, name: &str) -> bool {
    POLL_SCHEMA.iter().any(|&(k,n)| kind == k && name == n)
}

fn agent_schema_object(kind: &str, name: &str) -> bool {
    AGENT_SCHEMA.iter().any(|&(k, n)| kind == k && name == n)
}

#[derive(Debug, PartialEq, Eq)]
struct Fingerprints {
    legacy: String,
    agent: String,
    polls: String,
    invitations: String,
    replies: String,
    pins: String,
    views: String,
    group_invites: String,
    session_digest: String,
    complete: String,
}

/// Tables that say nothing about the data an install holds: `PRAGMA optimize`
/// fills the first from a random sample of rows, and sqlx writes how long each
/// migration took into the second.
fn ignored(table: &str) -> bool {
    table.starts_with("sqlite_stat") || table == "_sqlx_migrations"
}

/// One row, as one text line: table, rowid, then every column's bytes in hex.
///
/// The whole expression is built in SQL so that a column arrives as text whatever
/// it holds — `hex(CAST(col AS BLOB))` says the same thing about an integer, a
/// string and a blob, and NULL about a NULL, so no type is a special case and no
/// byte is lost.
fn row_line(table: &str, columns: &[String]) -> String {
    let mut sql = format!("SELECT '{table}|' || rowid");
    for column in columns {
        let column = column.replace('\'', "''");
        sql.push_str(&format!(
            " || '|' || IFNULL(hex(CAST(\"{column}\" AS BLOB)), 'NULL')"
        ));
    }
    sql.push_str(&format!(" FROM \"{table}\" ORDER BY rowid"));
    sql
}

/// Hash every schema object and row. The historical projection omits *only*
/// the enumerated additive objects and substitutes the pre-45 session DDL
/// only in the legacy and agent projections, removing the verified purpose
/// addition there too. All other group DDL and row bytes remain pinned.
/// The independent session partition and complete shape retain actual DDL
/// and rows.
#[derive(Clone, Copy)]
enum Projection {
    Legacy,
    Agent,
    Polls,
    Invitations,
    Replies,
    Pins,
    Views,
    GroupInvites,
    SessionDigest,
    Complete,
}

async fn fingerprint(db: &Database, projection: Projection) -> Result<String> {
    let mut hasher = Sha256::new();
    let mut objects: Vec<(String, String, Option<String>)> = sqlx::query_as(
        "SELECT type, name, sql FROM sqlite_master \
         WHERE type IN ('table', 'index', 'view', 'trigger') AND name NOT LIKE 'sqlite_%' \
         ORDER BY type, name",
    )
    .fetch_all(db.read_only())
    .await?;
    assert_eq!(
        objects
            .iter()
            .filter(|(kind, name, _)| agent_schema_object(kind, name))
            .count(),
        AGENT_SCHEMA.len(),
        "every intentional additive agent table, index and trigger must exist"
    );
    assert_eq!(
        objects.iter().filter(|(kind,name,_)| poll_schema_object(kind,name)).count(),
        POLL_SCHEMA.len(), "every intentional additive poll schema object must exist",
    );
    assert_eq!(objects.iter().filter(|(kind,name,_)| invitation_schema_object(kind,name)).count(),
        INVITATION_SCHEMA.len(), "every intentional additive invitation schema object must exist");
    assert_eq!(objects.iter().filter(|(kind,name,_)| reply_schema_object(kind,name)).count(),
        REPLY_SCHEMA.len(), "every intentional additive reply schema object must exist");
    assert_eq!(objects.iter().filter(|(kind,name,_)| pin_schema_object(kind,name)).count(),
        PIN_SCHEMA.len(), "every intentional additive pin schema object must exist");
    assert_eq!(objects.iter().filter(|(kind,name,_)| view_schema_object(kind,name)).count(),
        VIEW_SCHEMA.len(), "every intentional additive view-receipt schema object must exist");
    assert_eq!(objects.iter().filter(|(kind,name,_)| group_invite_object(kind,name)).count(), GROUP_INVITE_SCHEMA.len());
    assert_eq!(
        objects.iter().filter(|(kind, name, _)| session_schema_object(kind, name)).count(),
        SESSION_SCHEMA.len(), "the replacement session table and expiry index must exist",
    );
    objects.retain(|(kind,name,_)| match projection {
        Projection::Legacy => !agent_schema_object(kind,name) && !poll_schema_object(kind,name) && !invitation_schema_object(kind,name) && !reply_schema_object(kind,name) && !pin_schema_object(kind,name) && !group_invite_object(kind,name) && !view_schema_object(kind,name),
        Projection::Agent => !poll_schema_object(kind,name) && !invitation_schema_object(kind,name) && !reply_schema_object(kind,name) && !pin_schema_object(kind,name) && !group_invite_object(kind,name) && !view_schema_object(kind,name),
        Projection::Polls => poll_schema_object(kind,name),
        Projection::Invitations => invitation_schema_object(kind,name),
        Projection::Replies => reply_schema_object(kind,name),
        Projection::Pins => pin_schema_object(kind,name),
        Projection::Views => view_schema_object(kind,name),
        Projection::GroupInvites => group_invite_object(kind,name),
        Projection::SessionDigest => session_schema_object(kind,name),
        Projection::Complete => true,
    });
    for (kind, name, sql) in &objects {
        // Normalise line endings: the embedded DDL text depends on how the
        // migration file was checked out, and that is not a fact about storage.
        let historical = matches!(projection, Projection::Legacy | Projection::Agent);
        let actual_ddl = sql.clone().unwrap_or_default().replace('\r', "");
        let ddl = if historical && kind == "table" && name == "session" {
            LEGACY_SESSION_DDL.to_owned()
        } else if historical && kind == "table" && name == "groups" {
            pre_purpose_group_ddl(&actual_ddl)
        } else {
            actual_ddl
        };
        hasher.update(format!("schema {kind} {name} = {ddl};\n").as_bytes());
    }
    // Only tables hold rows worth fingerprinting. An index is a property of one,
    // and its own definition went through the schema pass above.
    let tables: Vec<String> = objects
        .into_iter()
        .filter(|(kind, _, _)| kind == "table")
        .map(|(_, name, _)| name)
        .collect();
    for name in &tables {
        if ignored(name) {
            continue;
        }
        let columns: Vec<(String,)> = sqlx::query_as(&format!(
            "SELECT name FROM pragma_table_info('{}') ORDER BY cid",
            name.replace('\'', "''")
        ))
        .fetch_all(db.read_only())
        .await?;
        let mut columns: Vec<String> = columns.into_iter().map(|(name,)| name).collect();
        if matches!(projection, Projection::Legacy | Projection::Agent) && name == "groups" {
            assert_eq!(columns.pop().as_deref(), Some("purpose"),
                "migration 46 may remove only its appended purpose column from the historical row projection");
        }
        let rows: Vec<String> = sqlx::query_scalar(&row_line(name, &columns))
            .fetch_all(db.read_only())
            .await?;
        for line in rows {
            hasher.update(line.as_bytes());
            hasher.update(b"\n");
        }
        hasher.update(format!("end {name}\n").as_bytes());
    }
    Ok(format!("{:x}", hasher.finalize()))
}

/// A database laid out the way a boot lays one out, and the fingerprint of what
/// it ends up holding.
///
/// With `with_registry` the instance is built exactly as `main` builds it — the
/// registry attached, `migrate_all` and the content migration run — with the flag
/// left off, which is the claim being made: a registry that resolved to `Single`
/// has to be indistinguishable from a process that never built one.
async fn laid_out(with_registry: bool) -> Result<Fingerprints> {
    let file = NamedTempFile::new()?;
    let uri = format!("sqlite://{}", file.path().to_str().unwrap());
    let orgs = tempfile::tempdir()?;
    let db = Database::new(&uri).await?;
    if with_registry {
        let registries = Databases::new(db.clone(), &uri);
        assert!(
            !registries.is_split(),
            "no CORTEX_ORG_DBS in the test environment means one database"
        );
        assert!(db.attach_registries(registries.clone()), "a registry is attached once");
        assert_eq!(registries.migrate_all().await?, 0, "single mode has nothing to migrate");
        assert_eq!(db.migrate_content_to_orgs().await?, 0, "and nothing to move");
    }
    script(&db).await?;
    for table in ["group_agent_bridge", "group_agent_turn"] {
        assert_eq!(
            db.table_rows(table).await?,
            0,
            "ordinary storage/maintenance must not implicitly enroll an agent or create an agent turn"
        );
    }
    for table in ["group_poll_option","group_poll_vote"] {
        assert_eq!(db.table_rows(table).await?,0,"ordinary chat storage must not implicitly create polls or votes");
    }
    assert_eq!(db.table_rows("org_invitation").await?, 0, "ordinary storage never creates account invitations");
    for table in ["group_message_reply","dm_message_reply"] {
        assert_eq!(db.table_rows(table).await?,0,"ordinary messages never create reply relationships");
    }
    assert_eq!(db.table_rows("group_message_pin").await?, 0, "ordinary storage never pins a message");
    for table in ["group_view_sharing", "group_message_view"] {
        assert_eq!(db.table_rows(table).await?, 0, "ordinary storage never opts in to or creates view reports");
    }
    assert_eq!(db.table_rows("group_invitation").await?, 0, "ordinary actions do not invite accounts");
    assert_eq!(db.table_rows("session").await?, 0, "ordinary storage must not create sessions");
    // Check the one purpose column independently before reconstructing older
    // projections; neither a nonempty default nor a changed column shape may
    // disappear behind the normalization.
    let purpose_shape: (i64, String, i64, Option<String>, i64) = sqlx::query_as(
        "SELECT cid, type, \"notnull\", dflt_value, pk FROM pragma_table_info('groups') WHERE name='purpose'"
    ).fetch_one(db.read_only()).await?;
    assert_eq!(purpose_shape, (6, "TEXT".to_owned(), 1, Some("''".to_owned()), 0),
        "migration 46 must append exactly one default-empty purpose column");
    let nonempty_purpose: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM groups WHERE typeof(purpose) != 'text' OR purpose != ''"
    ).fetch_one(db.read_only()).await?;
    assert_eq!(nonempty_purpose, 0, "ordinary storage must not implicitly set a group purpose");
    let sum = Fingerprints {
        legacy: fingerprint(&db, Projection::Legacy).await?,
        agent: fingerprint(&db, Projection::Agent).await?,
        polls: fingerprint(&db, Projection::Polls).await?,
        invitations: fingerprint(&db, Projection::Invitations).await?,
        replies: fingerprint(&db, Projection::Replies).await?,
        pins: fingerprint(&db, Projection::Pins).await?,
        views: fingerprint(&db, Projection::Views).await?,
        group_invites: fingerprint(&db, Projection::GroupInvites).await?,
        session_digest: fingerprint(&db, Projection::SessionDigest).await?,
        complete: fingerprint(&db, Projection::Complete).await?,
    };
    assert_eq!(
        orgs.path().read_dir()?.count(),
        0,
        "a single-mode install created a tenant database anyway"
    );
    Ok(sum)
}

/// Every content path a plain install uses, in one fixed order: create, persist
/// by OT, persist directly, upload, list, meter, count, delete, maintain.
async fn script(db: &Database) -> Result<()> {
    db.create_user_if_absent("owner", "Owner", "pw", "root", None).await?;
    let owner = db.get_user_by_email("owner").await?.expect("the owner exists");
    let org = db.create_org("Alpha", "alpha", 1).await?;
    let group = db.create_group(org.id, "Team", owner.id, 1, "group").await?;
    let ws = db.create_workspace(group.id, "Project", owner.id, 1).await?;
    let note = db.create_file(ws.id, "note.md", "fp-1", "text", None, 1).await?;
    db.create_file(ws.id, "other.md", "fp-2", "text", None, 1).await?;
    db.store(
        &note.doc_id,
        &PersistedDocument { text: "first revision".into(), language: Some("markdown".into()) },
    )
    .await?;
    db.store_document_text("fp-2", "second file's text").await?;
    db.create_uploaded_file(ws.id, "deck.pdf", "fp-3", Some("application/pdf"), None, b"pdf bytes", 1)
        .await?;
    let listed = db.list_files(ws.id).await?;
    assert_eq!(listed.len(), 3, "two notes and an upload");
    assert_eq!(
        listed.iter().find(|f| f.doc_id == "fp-2").map(|f| f.size),
        Some(18),
        "the size a client picks a viewer with is the text's byte length"
    );
    assert_eq!(db.org_content_bytes(org.id).await?, 41, "and the meter agrees with it");
    assert_eq!(db.count().await?, 2, "two documents stored");
    let doomed = db.create_file(ws.id, "doomed.md", "fp-4", "text", None, 1).await?;
    db.delete_file(doomed.id).await?;
    db.maintain(2_000_000_000, 180, false).await?;
    assert_eq!(db.load("fp-1").await?.text, "first revision", "and the survivors read back");
    assert!(db.load("fp-4").await.is_err(), "the deleted one stays deleted");
    assert_eq!(db.table_rows("document").await?, 2, "its content went with it");
    assert_eq!(db.org_of_doc("fp-4").await?.map(|_| 1), None, "and so did its route");
    Ok(())
}

#[tokio::test]
async fn a_single_mode_install_stores_what_it_always_stored() -> Result<()> {
    let once = laid_out(false).await?;
    assert_eq!(
        once.legacy, BEFORE_ROUTING,
        "legacy schema/data changed beyond the explicitly pinned migrations"
    );
    assert_eq!(
        once.agent, WITH_AGENT_TRANSPORT,
        "the pre-poll default storage shape differs from the intentional additive agent shape"
    );
    assert_eq!(
        once.session_digest, SESSION_DIGEST_PARTITION,
        "migration 45 must change only the session schema and leave it empty in this fixture"
    );
    assert_eq!(once.group_invites, GROUP_INVITE_PARTITION, "the existing-account invitation partition changed");
    assert_eq!(once.polls, POLL_PARTITION, "the additive poll schema differs from its measured empty-by-default partition");
    assert_eq!(once.invitations, INVITATION_PARTITION, "the additive invitation schema differs from its measured empty-by-default partition");
    assert_eq!(once.pins, PIN_PARTITION, "the pin schema differs from its measured partition");
    assert_eq!(once.views, VIEW_PARTITION, "the view receipt schema differs from its measured empty-by-default partition");
    assert_eq!(once.replies, REPLY_PARTITION, "the additive reply schema differs from its measured empty-by-default partition");
    assert_eq!(laid_out(false).await?, once, "the fingerprints are not stable run to run");
    Ok(())
}

#[tokio::test]
async fn a_registry_that_resolved_to_single_changes_nothing() -> Result<()> {
    assert_eq!(
        laid_out(true).await?,
        laid_out(false).await?,
        "a `Single` registry is not the same as no registry at all"
    );
    Ok(())
}


#[tokio::test]
async fn default_inline_upload_import_and_copy_retain_previous_row_shape() -> Result<()> {
    let file = NamedTempFile::new()?;
    let uri = format!("sqlite://{}", file.path().display());
    let db = Database::new(&uri).await?;
    assert_eq!(db.blob_backend(), "inline");
    db.create_user_if_absent("owner", "Owner", "pw", "root", None).await?;
    let owner = db.get_user_by_email("owner").await?.expect("owner exists");
    let org = db.create_org("Alpha", "alpha", 1).await?;
    let group = db.create_group(org.id, "Team", owner.id, 1, "group").await?;
    let ws = db.create_workspace(group.id, "Project", owner.id, 1).await?;
    let upload = db.create_uploaded_file(ws.id, "upload.bin", "upload", None, None, b"first", 1).await?;
    let imported = db.import_files(ws.id, &[ImportedFile {
        path: "import.bin".into(), mime: None, bytes: b"second".to_vec(), is_text: false,
    }], 1).await?;
    let imported_id = imported[0].id;
    async fn row(db: &Database, id: i64) -> Result<(Vec<u8>, Option<String>, Option<i64>, i64)> {
        Ok(sqlx::query_as("SELECT data,storage_key,size,revision FROM file_blob WHERE file_id=?")
            .bind(id).fetch_one(db.read_only()).await?)
    }
    assert_eq!(row(&db, upload.id).await?, (b"first".to_vec(), None, None, 1));
    assert_eq!(row(&db, imported_id).await?, (b"second".to_vec(), None, None, 1));
    assert_eq!(db.blob_bytes().await?, 11);

    // The existing store path measures the upload; a copy must preserve its
    // source size, including the other source's still-unmeasured NULL.
    db.store_blob(upload.id, b"measured").await?;
    let copied = db.transfer_files(ws.id, &[
        (upload.id, "upload-copy.bin".into()),
        (imported_id, "import-copy.bin".into()),
    ], true, false, &std::collections::HashMap::new(), 1).await?;
    assert_eq!(row(&db, copied[0].id).await?, (b"measured".to_vec(), None, Some(8), 1));
    assert_eq!(row(&db, copied[1].id).await?, (b"second".to_vec(), None, None, 1));
    assert_eq!(db.blob_bytes().await?, 28);
    Ok(())
}
