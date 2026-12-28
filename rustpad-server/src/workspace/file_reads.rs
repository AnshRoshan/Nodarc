//! Protected workspace byte materialization. The live cookie and the current
//! workspace/group relationships are checked while holding the same access
//! gate used by moves, membership changes, deletion and restore. Only detached
//! bytes pass beyond admission; the gate never covers ZIP compression or HTTP
//! delivery to a client.
use super::{clean_path, err, membership_group, now_secs, polls::no_store, FileBatch};
use crate::{
    auth::{DatabaseBusy, Forbidden, Unauthorized},
    current_document,
    database::{Database, User, Workspace},
    LiveDocs,
};
use anyhow::{anyhow, Result};
use std::io::Write;
use tokio::sync::{Semaphore, SemaphorePermit};
use warp::{
    http::{HeaderValue, StatusCode},
    hyper::Body,
    reply::Response,
    Rejection,
};

const MAX_FILES: usize = 5000;
const MAX_ARCHIVE_BYTES: usize = 256 * 1024 * 1024;
// An archive now temporarily owns an authorized uncompressed snapshot in
// addition to the final ZIP. Bound that memory and detached compression work.
static ARCHIVE_SLOTS: Semaphore = Semaphore::const_new(2);

#[derive(sqlx::FromRow)]
struct FileMeta {
    id: i64,
    workspace_id: i64,
    path: String,
    doc_id: String,
    kind: String,
    mime: Option<String>,
}

async fn actor(db: &Database, token: &str) -> Result<User, Rejection> {
    db.fresh_session_user(token, now_secs())
        .await
        .map_err(|e| warp::reject::custom(DatabaseBusy(e)))?
        .ok_or_else(|| warp::reject::custom(Unauthorized))
}

fn session_token(session: &Option<String>) -> Result<&str, Rejection> {
    session
        .as_deref()
        .ok_or_else(|| warp::reject::custom(Unauthorized))
}

/// Recheck authorization just before admitting the materialized bytes. Logout
/// and natural expiry can occur independently of the access gate, even while
/// moves and scope changes are excluded by it.
async fn finish_admission(db: &Database, token: &str, expected: &User) -> Result<(), Rejection> {
    let current = actor(db, token).await?;
    if (current.id, &current.role, current.org_id) != (expected.id, &expected.role, expected.org_id)
    {
        return Err(warp::reject::custom(Forbidden));
    }
    Ok(())
}

// The caller holds the access gate. Unlike ensure_ws's cached membership
// path, this lookup requires current group membership before content reads.
async fn workspace(db: &Database, user: &User, id: i64) -> Result<Workspace, Rejection> {
    let ws = db
        .get_workspace(id)
        .await
        .map_err(|e| warp::reject::custom(DatabaseBusy(e)))?
        .ok_or_else(|| warp::reject::custom(Forbidden))?;
    membership_group(db, user, ws.group_id).await?;
    Ok(ws)
}

async fn metadata(db: &Database, id: i64) -> Result<FileMeta, Rejection> {
    // No text content, object bytes or content-DB size lookup until the
    // workspace/group authorization has been established.
    sqlx::query_as("SELECT id,workspace_id,path,doc_id,kind,mime FROM file WHERE id=?")
        .bind(id)
        .fetch_optional(db.read_only())
        .await
        .map_err(|e| warp::reject::custom(DatabaseBusy(e.into())))?
        .ok_or_else(|| warp::reject::custom(Forbidden))
}

async fn bytes_for(db: &Database, live: &LiveDocs, file: &FileMeta) -> Result<(Vec<u8>, i64)> {
    if file.kind == "binary" {
        db.load_blob_with_revision(file.id)
            .await?
            .ok_or_else(|| anyhow!("blob missing"))
    } else {
        // Existing live OT snapshot, not merely the periodic DB copy.
        Ok((
            current_document(live, db, &file.doc_id)
                .await?
                .text
                .into_bytes(),
            0,
        ))
    }
}

fn missing_content() -> Response {
    no_store(err(
        StatusCode::INTERNAL_SERVER_ERROR,
        "file content missing",
    ))
}

pub(super) async fn raw(
    file_id: i64,
    session: Option<String>,
    db: Database,
    live: LiveDocs,
) -> Result<Response, Rejection> {
    let token = session_token(&session)?;
    let (file, bytes, revision) = {
        let _gate = crate::access_gate().read().await;
        let user = actor(&db, token).await?;
        let file = metadata(&db, file_id).await?;
        workspace(&db, &user, file.workspace_id).await?;
        let (bytes, revision) = match bytes_for(&db, &live, &file).await {
            Ok(data) => data,
            Err(_) => return Ok(missing_content()),
        };
        finish_admission(&db, token, &user).await?;
        (file, bytes, revision)
    };
    // Preserve the existing preview wire types and revision. A supplied MIME
    // is not authority to serve active HTML/SVG/JS from the application origin.
    let mime = if file.kind == "binary" {
        preview_mime(file.mime.as_deref().unwrap_or_default())
    } else {
        HeaderValue::from_static("text/plain; charset=utf-8")
    };
    Ok(warp::http::Response::builder()
        .header("content-type", mime)
        .header("cache-control", "no-store")
        .header("x-cortex-revision", revision)
        .body(Body::from(bytes))
        .expect("valid response"))
}

/// Keep existing media/PDF preview compatibility. MIME types have
/// case-insensitive essences and optional parameters, so an SVG's active
/// document type must not escape the existing byte-stream fallback based on
/// spelling or parameters. This does not infer a MIME from uploaded bytes.
fn preview_mime(mime: &str) -> HeaderValue {
    let essence = mime.split(';').next().unwrap_or_default().trim();
    if mime == "application/pdf"
        || mime.starts_with("image/") && !essence.eq_ignore_ascii_case("image/svg+xml")
        || mime.starts_with("audio/")
        || mime.starts_with("video/")
    {
        HeaderValue::from_str(mime)
            .unwrap_or_else(|_| HeaderValue::from_static("application/octet-stream"))
    } else {
        HeaderValue::from_static("application/octet-stream")
    }
}

pub(super) async fn download(
    file_id: i64,
    session: Option<String>,
    db: Database,
    live: LiveDocs,
) -> Result<Response, Rejection> {
    let token = session_token(&session)?;
    let (file, bytes) = {
        let _gate = crate::access_gate().read().await;
        let user = actor(&db, token).await?;
        let file = metadata(&db, file_id).await?;
        workspace(&db, &user, file.workspace_id).await?;
        let (bytes, _) = match bytes_for(&db, &live, &file).await {
            Ok(data) => data,
            Err(_) => return Ok(missing_content()),
        };
        finish_admission(&db, token, &user).await?;
        // Audit while the original dataset/actor still exists. An admitted
        // snapshot may later fail delivery, and a later restore must never
        // receive the previous dataset's audit path/name under reused IDs.
        let _ = db
            .audit(
                user.org_id,
                Some(user.id),
                "download",
                Some(&file.path),
                now_secs(),
            )
            .await;
        finish_admission(&db, token, &user).await?;
        (file, bytes)
    };
    let filename = safe_download_filename(
        file.path.rsplit('/').next().unwrap_or("download"),
        "download",
    );
    Ok(warp::http::Response::builder()
        .header(
            "content-disposition",
            format!("attachment; filename=\"{filename}\""),
        )
        .header("content-type", "application/octet-stream")
        .header("cache-control", "no-store")
        .body(Body::from(bytes))
        .expect("valid response"))
}

/// Keep the download header bounded and ASCII even for Unicode path names.
fn safe_download_filename(name: &str, fallback: &str) -> String {
    let s: String = name
        .chars()
        .take(180)
        .map(|c| {
            if c.is_ascii() && (c.is_ascii_alphanumeric() || " ._-()[]".contains(c)) {
                c
            } else {
                '_'
            }
        })
        .collect();
    let s = s.trim_matches(|c: char| c == ' ' || c == '.').to_string();
    if s.is_empty() {
        fallback.to_string()
    } else {
        s
    }
}

enum Entry {
    Directory(String),
    File(String, Vec<u8>),
}

/// Capture every selected file's path and content before releasing the scope
/// guard. The resulting entries have no DB/file IDs or live references to be
/// resolved again outside authorization. Preserve the old archive limits and
/// .keep marker semantics, with bounded checked byte accounting.
async fn capture(files: &[FileMeta], db: &Database, live: &LiveDocs) -> Result<Vec<Entry>> {
    if files.len() > MAX_FILES {
        anyhow::bail!("too many files for one archive");
    }
    let mut entries = Vec::new();
    let mut total = 0usize;
    let mut dirs = std::collections::HashSet::new();
    for file in files {
        let path = clean_path(&file.path).ok_or_else(|| anyhow!("invalid stored path"))?;
        if path == ".keep" || path.ends_with("/.keep") {
            if let Some(folder) = path.strip_suffix("/.keep") {
                if dirs.insert(folder.to_string()) {
                    entries.push(Entry::Directory(format!("{folder}/")));
                }
            }
            continue;
        }
        let (bytes, _) = bytes_for(db, live, file).await?;
        total = total
            .checked_add(bytes.len())
            .ok_or_else(|| anyhow!("archive exceeds 256 MB"))?;
        if total > MAX_ARCHIVE_BYTES {
            anyhow::bail!("archive exceeds 256 MB");
        }
        entries.push(Entry::File(path, bytes));
    }
    Ok(entries)
}

fn encode(entries: Vec<Entry>) -> Result<Vec<u8>> {
    let mut buf = Vec::new();
    {
        let mut zip = zip::ZipWriter::new(std::io::Cursor::new(&mut buf));
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated);
        for entry in entries {
            match entry {
                Entry::Directory(path) => zip.add_directory(path, options)?,
                Entry::File(path, bytes) => {
                    zip.start_file(path, options)?;
                    zip.write_all(&bytes)?;
                }
            }
        }
        zip.finish()?;
    }
    Ok(buf)
}

async fn compress(entries: Vec<Entry>, slot: SemaphorePermit<'static>) -> Result<Vec<u8>> {
    // The access gate has already been released; preserve the resource slot
    // even if the requesting HTTP future disappears during compression.
    Ok(tokio::task::spawn_blocking(move || {
        let _slot = slot;
        encode(entries)
    })
    .await??)
}

fn archive_failure(error: &anyhow::Error) -> Response {
    let too_large = error.to_string().contains("archive exceeds")
        || error.to_string().contains("too many files");
    no_store(err(
        if too_large {
            StatusCode::PAYLOAD_TOO_LARGE
        } else {
            StatusCode::INTERNAL_SERVER_ERROR
        },
        if too_large {
            "archive exceeds the download limit"
        } else {
            "file content missing; archive could not be built"
        },
    ))
}

fn archive_busy() -> Response {
    no_store(err(
        StatusCode::TOO_MANY_REQUESTS,
        "archive workers are busy; please try again shortly",
    ))
}

fn archive_reply(bytes: Vec<u8>, name: &str) -> Response {
    let name = safe_download_filename(name, "workspace");
    warp::http::Response::builder()
        .header(
            "content-disposition",
            format!("attachment; filename=\"{name}.zip\""),
        )
        .header("content-type", "application/zip")
        .header("cache-control", "no-store")
        .body(Body::from(bytes))
        .expect("valid response")
}

/// Export a whole authorized workspace. Limit the metadata read itself to
/// MAX_FILES + 1 so a previously large workspace fails rather than truncates.
pub(super) async fn export(
    ws_id: i64,
    session: Option<String>,
    db: Database,
    live: LiveDocs,
) -> Result<Response, Rejection> {
    let token = session_token(&session)?;
    let (name, entries, slot) = {
        let _gate = crate::access_gate().read().await;
        let user = actor(&db, token).await?;
        let ws = workspace(&db, &user, ws_id).await?;
        let Ok(slot) = ARCHIVE_SLOTS.try_acquire() else {
            return Ok(archive_busy());
        };
        let files: Vec<FileMeta> = sqlx::query_as("SELECT id,workspace_id,path,doc_id,kind,mime FROM file WHERE workspace_id=? ORDER BY path LIMIT ?")
            .bind(ws.id).bind((MAX_FILES + 1) as i64).fetch_all(db.read_only()).await
            .map_err(|e| warp::reject::custom(DatabaseBusy(e.into())))?;
        let entries = match capture(&files, &db, &live).await {
            Ok(entries) => entries,
            Err(e) => return Ok(archive_failure(&e)),
        };
        finish_admission(&db, token, &user).await?;
        let _ = db
            .audit(
                user.org_id,
                Some(user.id),
                "export_workspace",
                Some(&ws.name),
                now_secs(),
            )
            .await;
        finish_admission(&db, token, &user).await?;
        (ws.name, entries, slot)
    };
    let buf = match compress(entries, slot).await {
        Ok(buf) => buf,
        Err(e) => return Ok(archive_failure(&e)),
    };
    Ok(archive_reply(buf, &name))
}

/// ZIP the selected files only. Reject duplicates and mixed workspace IDs;
/// no file contents are read unless the complete selection is authorized.
pub(super) async fn archive(
    session: Option<String>,
    db: Database,
    live: LiveDocs,
    body: FileBatch,
) -> Result<Response, Rejection> {
    let token = session_token(&session)?;
    let (entries, slot) = {
        let _gate = crate::access_gate().read().await;
        let user = actor(&db, token).await?;
        if body.ids.is_empty() || body.ids.len() > MAX_FILES {
            return Ok(no_store(err(
                StatusCode::BAD_REQUEST,
                "select 1–5000 files",
            )));
        }
        let mut ids = body.ids;
        ids.sort_unstable();
        let requested = ids.len();
        ids.dedup();
        if ids.len() != requested {
            return Ok(no_store(err(StatusCode::BAD_REQUEST, "duplicate file id")));
        }
        let mut workspace_id = None;
        let mut files = Vec::new();
        for id in ids {
            let file = metadata(&db, id).await?;
            // All same-workspace file membership checks share one current
            // authorization under the scope guard. A mixed selection must
            // still authorize the other workspace before returning its error.
            if workspace_id != Some(file.workspace_id) {
                workspace(&db, &user, file.workspace_id).await?;
                if workspace_id.is_some() {
                    return Ok(no_store(err(
                        StatusCode::BAD_REQUEST,
                        "select files in one workspace",
                    )));
                }
                workspace_id = Some(file.workspace_id);
            }
            files.push(file);
        }
        let Ok(slot) = ARCHIVE_SLOTS.try_acquire() else {
            return Ok(archive_busy());
        };
        let entries = match capture(&files, &db, &live).await {
            Ok(entries) => entries,
            Err(e) => return Ok(archive_failure(&e)),
        };
        finish_admission(&db, token, &user).await?;
        let _ = db
            .audit(
                user.org_id,
                Some(user.id),
                "download_files",
                Some(&format!("{} files", files.len())),
                now_secs(),
            )
            .await;
        finish_admission(&db, token, &user).await?;
        (entries, slot)
    };
    let buf = match compress(entries, slot).await {
        Ok(buf) => buf,
        Err(e) => return Ok(archive_failure(&e)),
    };
    Ok(archive_reply(buf, "selected-files"))
}

// Keep the preexisting native ZIP round-trip proof on the exact new capture
// and encoding implementation, without inventing a second archive writer.
#[cfg(test)]
pub(super) async fn make_archive_for_test(
    files: &[crate::database::FileRow],
    db: &Database,
    live: &LiveDocs,
) -> Result<Vec<u8>> {
    let files = files
        .iter()
        .map(|f| FileMeta {
            id: f.id,
            workspace_id: f.workspace_id,
            path: f.path.clone(),
            doc_id: f.doc_id.clone(),
            kind: f.kind.clone(),
            mime: f.mime.clone(),
        })
        .collect::<Vec<_>>();
    encode(capture(&files, db, live).await?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};
    use std::io::Read;
    use std::sync::Arc;
    use warp::Filter;

    const VIEWER: &str = "fixture-file-viewer";
    const OWNER: &str = "fixture-file-owner";
    const OUTSIDE: &str = "fixture-file-outsider";
    const DB_TEXT: &str = "fixture database text";
    const LIVE_TEXT: &str = "fixture live editor text";
    const BINARY: &[u8] = &[0, 17, 255];

    struct Fixture {
        _file: tempfile::NamedTempFile,
        db: Database,
        ws: Workspace,
        other_ws: Workspace,
        hidden_group: i64,
        text: crate::database::FileRow,
        binary: crate::database::FileRow,
        keep: crate::database::FileRow,
        other: crate::database::FileRow,
        viewer: i64,
        live: LiveDocs,
    }

    async fn fixture() -> Fixture {
        let file = tempfile::NamedTempFile::new().unwrap();
        let db = Database::new(&format!("sqlite://{}", file.path().display()))
            .await
            .unwrap();
        let org = db
            .create_org("Fixture Team", "fixture-team", 1)
            .await
            .unwrap()
            .id;
        for (username, token) in [
            ("fixture-owner", OWNER),
            ("fixture-viewer", VIEWER),
            ("fixture-outsider", OUTSIDE),
        ] {
            db.create_user_if_absent(username, username, "fixture-hash", "user", Some(org))
                .await
                .unwrap();
            let actor = db.get_user_by_email(username).await.unwrap().unwrap();
            db.create_session(token, actor.id, now_secs() + 3600)
                .await
                .unwrap();
        }
        let owner = db
            .get_user_by_email("fixture-owner")
            .await
            .unwrap()
            .unwrap()
            .id;
        let viewer = db
            .get_user_by_email("fixture-viewer")
            .await
            .unwrap()
            .unwrap()
            .id;
        let group = db
            .create_group(org, "Fixture Room", owner, 1, "group")
            .await
            .unwrap()
            .id;
        db.add_group_member(group, viewer, "member").await.unwrap();
        let hidden_group = db
            .create_group(org, "Fixture Hidden", owner, 1, "group")
            .await
            .unwrap()
            .id;
        let ws = db
            .create_workspace(group, "Fixture Files", owner, 1)
            .await
            .unwrap();
        let other_ws = db
            .create_workspace(group, "Fixture Other", owner, 1)
            .await
            .unwrap();
        let text = db
            .create_uploaded_file(
                ws.id,
                "docs/note.txt",
                "fixture-file-doc",
                None,
                Some(DB_TEXT),
                DB_TEXT.as_bytes(),
                1,
            )
            .await
            .unwrap();
        let binary = db
            .create_uploaded_file(
                ws.id,
                "board/data.bin",
                "fixture-file-binary",
                Some("application/octet-stream"),
                None,
                BINARY,
                1,
            )
            .await
            .unwrap();
        let keep = db
            .create_file(ws.id, "empty/.keep", "fixture-file-keep", "text", None, 1)
            .await
            .unwrap();
        let other = db
            .create_file(
                other_ws.id,
                "other.txt",
                "fixture-file-other",
                "text",
                None,
                1,
            )
            .await
            .unwrap();
        Fixture {
            _file: file,
            db,
            ws,
            other_ws,
            hidden_group,
            text,
            binary,
            keep,
            other,
            viewer,
            live: Default::default(),
        }
    }

    fn req(token: &str, path: &str, body: Option<Value>) -> warp::test::RequestBuilder {
        let mut req = warp::test::request()
            .method(if body.is_some() { "POST" } else { "GET" })
            .path(path)
            .header("cookie", format!("authpad_session={token}"));
        if let Some(body) = body {
            req = req.json(&body);
        }
        req
    }

    async fn request(
        f: &Fixture,
        token: &str,
        path: &str,
        body: Option<Value>,
    ) -> warp::http::Response<bytes::Bytes> {
        let api = super::super::routes(f.db.clone(), f.live.clone(), Default::default(), None)
            .recover(crate::auth::handle_rejection);
        req(token, path, body).reply(&api).await
    }

    fn zip_entries(bytes: &[u8]) -> std::collections::BTreeMap<String, Vec<u8>> {
        let mut zip = zip::ZipArchive::new(std::io::Cursor::new(bytes)).unwrap();
        let mut entries = std::collections::BTreeMap::new();
        for i in 0..zip.len() {
            let mut item = zip.by_index(i).unwrap();
            let name = item.name().to_string();
            let mut contents = Vec::new();
            item.read_to_end(&mut contents).unwrap();
            entries.insert(name, contents);
        }
        entries
    }

    #[tokio::test]
    async fn file_materialization_preserves_live_text_binary_revision_and_zip_selection() {
        let f = fixture().await;
        let live = Arc::new(crate::rustpad::Rustpad::from(
            crate::database::PersistedDocument {
                text: LIVE_TEXT.into(),
                language: None,
            },
        ));
        f.live
            .insert(f.text.doc_id.clone(), crate::Document::new(live, None));
        let text_path = format!("/files/{}/raw", f.text.id);
        let raw = request(&f, VIEWER, &text_path, None).await;
        assert_eq!(raw.status(), StatusCode::OK);
        assert_eq!(raw.headers()["cache-control"], "no-store");
        assert_eq!(raw.headers()["content-type"], "text/plain; charset=utf-8");
        assert_eq!(raw.body().as_ref(), LIVE_TEXT.as_bytes());
        assert_eq!(f.db.load(&f.text.doc_id).await.unwrap().text, DB_TEXT);
        let binary = request(&f, VIEWER, &format!("/files/{}/raw", f.binary.id), None).await;
        assert_eq!(binary.status(), StatusCode::OK);
        assert_eq!(binary.headers()["cache-control"], "no-store");
        let (_, revision) =
            f.db.load_blob_with_revision(f.binary.id)
                .await
                .unwrap()
                .unwrap();
        assert_eq!(
            binary.headers()["x-cortex-revision"]
                .to_str()
                .unwrap()
                .parse::<i64>()
                .unwrap(),
            revision
        );
        assert_eq!(binary.body().as_ref(), BINARY);
        let downloaded = request(&f, VIEWER, &format!("/files/{}/download", f.text.id), None).await;
        assert_eq!(downloaded.status(), StatusCode::OK);
        assert_eq!(downloaded.headers()["cache-control"], "no-store");
        assert!(downloaded.headers()["content-disposition"]
            .to_str()
            .unwrap()
            .contains("note.txt"));
        assert_eq!(downloaded.body().as_ref(), LIVE_TEXT.as_bytes());
        let exported = request(&f, VIEWER, &format!("/workspaces/{}/export", f.ws.id), None).await;
        assert_eq!(exported.status(), StatusCode::OK);
        assert_eq!(exported.headers()["cache-control"], "no-store");
        let entries = zip_entries(exported.body());
        assert_eq!(entries.len(), 3);
        assert_eq!(entries["docs/note.txt"], LIVE_TEXT.as_bytes());
        assert_eq!(entries["board/data.bin"], BINARY);
        assert!(entries.contains_key("empty/"));
        let selected = request(
            &f,
            VIEWER,
            "/files/archive",
            Some(json!({"ids":[f.text.id,f.keep.id]})),
        )
        .await;
        assert_eq!(selected.status(), StatusCode::OK);
        assert_eq!(selected.headers()["cache-control"], "no-store");
        let selected = zip_entries(selected.body());
        assert_eq!(selected.len(), 2);
        assert_eq!(selected["docs/note.txt"], LIVE_TEXT.as_bytes());
        assert!(selected.contains_key("empty/"));
        for ids in [
            json!([]),
            json!([f.text.id, f.text.id]),
            json!([f.text.id, f.other.id]),
            json!(vec![f.text.id; MAX_FILES + 1]),
        ] {
            assert_eq!(
                request(&f, VIEWER, "/files/archive", Some(json!({"ids":ids})))
                    .await
                    .status(),
                StatusCode::BAD_REQUEST
            );
        }
        for (path, body) in [
            (text_path.clone(), None),
            (format!("/files/{}/download", f.text.id), None),
            (format!("/workspaces/{}/export", f.ws.id), None),
            (
                String::from("/files/archive"),
                Some(json!({"ids":[f.text.id]})),
            ),
        ] {
            assert_eq!(
                request(&f, OUTSIDE, &path, body).await.status(),
                StatusCode::FORBIDDEN
            );
        }
    }

    #[tokio::test]
    async fn raw_preview_preserves_supported_media_and_neutralizes_active_or_invalid_mime() {
        let f = fixture().await;
        // Only synthetic bytes: this is a header/transport contract test,
        // not a decoder test and not a claim the MIME was content-verified.
        for (i, (declared, expected)) in [
            ("image/png", "image/png"),
            ("image/jpeg; quality=80", "image/jpeg; quality=80"),
            ("application/pdf", "application/pdf"),
            ("audio/ogg", "audio/ogg"),
            ("video/mp4", "video/mp4"),
            ("image/svg+xml", "application/octet-stream"),
            ("image/SVG+XML; charset=utf-8", "application/octet-stream"),
            ("image/svg+xml ; charset=UTF-8", "application/octet-stream"),
            ("text/html", "application/octet-stream"),
            ("image/png\n", "application/octet-stream"),
        ]
        .into_iter()
        .enumerate()
        {
            let file =
                f.db.create_uploaded_file(
                    f.ws.id,
                    &format!("fixture-{i}.bin"),
                    &format!("mime-fixture-{i}"),
                    Some(declared),
                    None,
                    BINARY,
                    1,
                )
                .await
                .unwrap();
            let raw = request(&f, VIEWER, &format!("/files/{}/raw", file.id), None).await;
            assert_eq!(raw.status(), StatusCode::OK);
            assert_eq!(raw.headers()["content-type"], expected);
            assert_eq!(raw.headers()["cache-control"], "no-store");
            assert_eq!(raw.body().as_ref(), BINARY);
            let downloaded =
                request(&f, VIEWER, &format!("/files/{}/download", file.id), None).await;
            assert_eq!(downloaded.status(), StatusCode::OK);
            assert_eq!(
                downloaded.headers()["content-type"],
                "application/octet-stream"
            );
            assert!(downloaded.headers()["content-disposition"]
                .to_str()
                .unwrap()
                .starts_with("attachment;"));
            assert_eq!(downloaded.body().as_ref(), BINARY);
        }
    }

    #[tokio::test]
    async fn queued_file_reads_refuse_revoked_membership_even_with_cached_positive() {
        let f = fixture().await;
        assert!(f
            .db
            .get_session_user(VIEWER, now_secs())
            .await
            .unwrap()
            .is_some());
        assert!(f.db.is_group_member(f.ws.group_id, f.viewer).await.unwrap());
        let api = super::super::routes(f.db.clone(), f.live.clone(), Default::default(), None)
            .recover(crate::auth::handle_rejection);
        let gate = crate::access_gate().write().await;
        let path = format!("/files/{}/raw", f.text.id);
        let waiting = req(VIEWER, &path, None).reply(&api);
        tokio::pin!(waiting);
        assert!(futures::poll!(&mut waiting).is_pending());
        // Deliberately retain an older positive cache entry, to prove the
        // protected read uses actual current membership rather than it.
        sqlx::query("DELETE FROM group_member WHERE group_id=? AND user_id=?")
            .bind(f.ws.group_id)
            .bind(f.viewer)
            .execute(f.db.write())
            .await
            .unwrap();
        drop(gate);
        assert_eq!(waiting.await.status(), StatusCode::FORBIDDEN);
        assert_eq!(
            request(
                &f,
                VIEWER,
                &format!("/files/{}/download", f.binary.id),
                None
            )
            .await
            .status(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            request(&f, VIEWER, &format!("/workspaces/{}/export", f.ws.id), None)
                .await
                .status(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            request(
                &f,
                VIEWER,
                "/files/archive",
                Some(json!({"ids":[f.text.id]}))
            )
            .await
            .status(),
            StatusCode::FORBIDDEN
        );
    }

    #[tokio::test]
    async fn queued_zip_does_not_follow_workspace_reparent_to_hidden_group() {
        let f = fixture().await;
        let api = super::super::routes(f.db.clone(), f.live.clone(), Default::default(), None)
            .recover(crate::auth::handle_rejection);
        let gate = crate::access_gate().write().await;
        let waiting = req(
            VIEWER,
            "/files/archive",
            Some(json!({"ids":[f.text.id,f.binary.id]})),
        )
        .reply(&api);
        tokio::pin!(waiting);
        assert!(futures::poll!(&mut waiting).is_pending());
        f.db.move_workspace_to_group(&f.ws, f.hidden_group)
            .await
            .unwrap();
        drop(gate);
        assert_eq!(waiting.await.status(), StatusCode::FORBIDDEN);
        assert_eq!(
            request(&f, VIEWER, &format!("/workspaces/{}/export", f.ws.id), None)
                .await
                .status(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            request(&f, VIEWER, &format!("/files/{}/raw", f.text.id), None)
                .await
                .status(),
            StatusCode::FORBIDDEN
        );
        let owner = request(&f, OWNER, &format!("/files/{}/raw", f.text.id), None).await;
        assert_eq!(owner.status(), StatusCode::OK);
        assert_eq!(owner.body().as_ref(), DB_TEXT.as_bytes());
        // Unrelated still-authorized workspace remains available.
        assert_eq!(
            request(
                &f,
                VIEWER,
                &format!("/workspaces/{}/export", f.other_ws.id),
                None
            )
            .await
            .status(),
            StatusCode::OK
        );
    }

    #[tokio::test]
    async fn queued_download_refuses_session_removed_by_same_id_restore_and_expiry() {
        let f = fixture().await;
        // Portable whole-instance imports require a root account. Keep a
        // separate fixture root rather than elevating the ordinary room owner.
        f.db.create_user_if_absent(
            "fixture-root",
            "Fixture Root",
            "fixture-root-hash",
            "root",
            None,
        )
        .await
        .unwrap();
        assert!(f
            .db
            .get_session_user(VIEWER, now_secs())
            .await
            .unwrap()
            .is_some());
        let snapshot = f.db.export_snapshot().await.unwrap();
        let tables: Vec<(String, Vec<Value>)> = Database::MIGRATE_TABLES
            .iter()
            .map(|table| {
                (
                    table.to_string(),
                    snapshot[*table].as_array().unwrap().clone(),
                )
            })
            .collect();
        let api = super::super::routes(f.db.clone(), f.live.clone(), Default::default(), None)
            .recover(crate::auth::handle_rejection);
        let gate = crate::access_gate().write().await;
        let path = format!("/files/{}/download", f.text.id);
        let waiting = req(VIEWER, &path, None).reply(&api);
        tokio::pin!(waiting);
        assert!(futures::poll!(&mut waiting).is_pending());
        f.db.import_replace_all(&tables).await.unwrap();
        drop(gate);
        assert_eq!(waiting.await.status(), StatusCode::UNAUTHORIZED);
        assert_eq!(
            request(&f, VIEWER, &format!("/workspaces/{}/export", f.ws.id), None)
                .await
                .status(),
            StatusCode::UNAUTHORIZED
        );
        f.db.create_session("fresh-file-fixture", f.viewer, now_secs() + 3600)
            .await
            .unwrap();
        assert_eq!(
            request(&f, "fresh-file-fixture", &path, None)
                .await
                .status(),
            StatusCode::OK
        );
        f.db.create_session("expired-file-fixture", f.viewer, now_secs() - 1)
            .await
            .unwrap();
        assert_eq!(
            request(&f, "expired-file-fixture", &path, None)
                .await
                .status(),
            StatusCode::UNAUTHORIZED
        );
        // Logout/expiry is also checked at the end of byte admission, rather
        // than only at the initial lookup. A cached User is not proof.
        let old_actor =
            f.db.get_session_user("fresh-file-fixture", now_secs())
                .await
                .unwrap()
                .unwrap();
        sqlx::query("DELETE FROM session WHERE token_digest=?")
            .bind(crate::auth::session_token_digest("fresh-file-fixture"))
            .execute(f.db.write())
            .await
            .unwrap();
        let denied = finish_admission(&f.db, "fresh-file-fixture", &old_actor)
            .await
            .unwrap_err();
        assert!(denied.find::<Unauthorized>().is_some());
    }
}
