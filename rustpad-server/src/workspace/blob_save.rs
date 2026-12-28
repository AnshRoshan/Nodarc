//! Explicit revisioned board/sheet saves. No gate is held while reading a
//! client body. Check the live session and scope on both sides of that wait.
use super::{err, now_secs, polls::no_store};
use crate::{
    auth::{DatabaseBusy, Forbidden, Unauthorized},
    database::{Database, Quota, SaveTarget},
};
use bytes::Buf;
use futures::{Stream, TryStreamExt};
use serde_json::json;
use warp::{http::StatusCode, reply::{Reply, Response}, Rejection};

const MAX_SAVE_BYTES: usize = 32 * 1024 * 1024;

fn conflict() -> Response {
    no_store(err(StatusCode::CONFLICT, "file changed; retry with latest revision"))
}

async fn target(db: &Database, token: &str, id: i64) -> Result<SaveTarget, Rejection> {
    if let Some(row) = db.blob_save_target(token, id).await
        .map_err(|e| warp::reject::custom(DatabaseBusy(e)))? {
        return Ok(row);
    }
    if db.fresh_live_session(token).await.map_err(|e| warp::reject::custom(DatabaseBusy(e)))?.is_none() {
        Err(warp::reject::custom(Unauthorized))
    } else {
        Err(warp::reject::custom(Forbidden))
    }
}

pub(super) async fn save<S, B>(
    file_id: i64, session: Option<String>, db: Database, expected: Option<i64>, body: S,
) -> Result<Response, Rejection>
where
    S: Stream<Item = Result<B, warp::Error>> + Send,
    B: Buf + Send,
{
    let token = session.ok_or_else(|| warp::reject::custom(Unauthorized))?;
    let admitted = {
        let _gate = crate::access_gate().read().await;
        target(&db, &token, file_id).await?
    };
    if admitted.kind != "binary" {
        return Ok(no_store(err(StatusCode::BAD_REQUEST, "not a binary file")));
    }
    let Some(expected) = expected else {
        return Ok(no_store(err(StatusCode::BAD_REQUEST, "missing file revision")));
    };
    if admitted.revision != Some(expected) { return Ok(conflict()); }

    // Enforce actual bytes independent of Content-Length (also accept
    // streaming and keepalive PUTs). Do not collect an unlimited stream.
    futures::pin_mut!(body);
    let mut raw = Vec::new();
    loop {
        match body.try_next().await {
            Ok(None) => break,
            Err(_) => return Ok(no_store(err(StatusCode::BAD_REQUEST, "incomplete file body"))),
            Ok(Some(mut chunk)) => {
                if chunk.remaining() > MAX_SAVE_BYTES - raw.len() {
                    return Ok(no_store(err(StatusCode::PAYLOAD_TOO_LARGE, "file save is too large")));
                }
                while chunk.has_remaining() {
                    let part = chunk.chunk();
                    let n = part.len();
                    raw.extend_from_slice(part);
                    chunk.advance(n);
                }
            }
        }
    }

    let _gate = crate::access_gate().read().await;
    let current = target(&db, &token, file_id).await?;
    if !admitted.same_resource(&current) { return Err(warp::reject::custom(Forbidden)); }
    if current.revision != Some(expected) { return Ok(conflict()); }
    // Preserve the existing rewrite-growth quota. A CAS on the same revision
    // makes a stale size measurement incapable of overwriting a newer blob.
    let _quota = match current.actor_org {
        None => None,
        Some(org) => {
            let limit = crate::licence::plan_for(org, now_secs()).storage_bytes();
            match db.reserve_content_bytes(org, raw.len() as i64 - current.size, limit).await {
                Ok(Quota::Unlimited) => None,
                Ok(Quota::Admitted(hold)) => Some(hold),
                Ok(Quota::Over) => return Ok(no_store(err(StatusCode::INSUFFICIENT_STORAGE,
                    "this organization has used the storage in its plan"))),
                Err(e) => return Err(warp::reject::custom(DatabaseBusy(e))),
            }
        }
    };
    match db.save_scoped_blob(&token, file_id, &admitted, expected, &raw).await
        .map_err(|e| warp::reject::custom(DatabaseBusy(e)))? {
        Some(revision) => Ok(no_store(warp::reply::json(&json!({"ok":true,"revision": revision})).into_response())),
        None => {
            let final_scope = target(&db, &token, file_id).await?;
            if !admitted.same_resource(&final_scope) { return Err(warp::reject::custom(Forbidden)); }
            Ok(conflict())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{auth::handle_rejection, database::Workspace};
    use bytes::Bytes;
    use std::time::Duration;
    use tokio::sync::oneshot;
    use warp::Filter;

    const TOKEN: &str = "autosave-fixture";
    struct Fixture {
        _tmp: tempfile::NamedTempFile,
        db: Database,
        ws: Workspace,
        other: i64,
        id: i64,
        rev: i64,
        user: i64,
    }

    async fn fixture() -> Fixture {
        let tmp = tempfile::NamedTempFile::new().unwrap();
        let db = Database::new(&format!("sqlite://{}", tmp.path().display())).await.unwrap();
        let org = db.create_org("Fixture", "fixture", 1).await.unwrap().id;
        db.create_user_if_absent("board-user","board-user","fixture","user",Some(org)).await.unwrap();
        let user = db.get_user_by_email("board-user").await.unwrap().unwrap().id;
        db.create_session(TOKEN,user,now_secs()+3600).await.unwrap();
        let g = db.create_group(org,"First",user,1,"org").await.unwrap().id;
        let other = db.create_group(org,"Second",user,1,"org").await.unwrap().id;
        let ws = db.create_workspace(g,"Files",user,1).await.unwrap();
        let id = db.create_uploaded_file(ws.id,"board.board","fixture-autosave-doc",Some("application/octet-stream"),
            None,b"initial",1).await.unwrap().id;
        let (_,rev) = db.load_blob_with_revision(id).await.unwrap().unwrap();
        Fixture { _tmp:tmp, db, ws, other, id, rev, user }
    }

    async fn put(f: &Fixture, token: &str, rev: Option<i64>, body: Vec<u8>)
            -> warp::http::Response<Bytes> {
        let api = super::super::routes(f.db.clone(),Default::default(),Default::default(),None)
            .recover(handle_rejection);
        let mut req = warp::test::request().method("PUT").path(&format!("/files/{}/blob",f.id))
            .header("cookie",format!("authpad_session={token}"))
            .header("content-type","application/octet-stream");
        if let Some(rev)=rev { req=req.header("x-cortex-revision",rev.to_string()); }
        req.body(body).reply(&api).await
    }

    #[tokio::test]
    async fn raw_route_writes_one_revision_and_rejects_stale_writer() {
        let f = fixture().await;
        let (one,two) = tokio::join!(
            put(&f,TOKEN,Some(f.rev),vec![0,1,255]),
            put(&f,TOKEN,Some(f.rev),vec![7,2,255])
        );
        let (winner,loser,bytes) = if one.status()==StatusCode::OK {
            (one,two,vec![0,1,255])
        } else { (two,one,vec![7,2,255]) };
        assert_eq!(winner.status(), StatusCode::OK);
        assert_eq!(loser.status(), StatusCode::CONFLICT);
        assert_eq!(serde_json::from_slice::<serde_json::Value>(winner.body()).unwrap()["revision"],f.rev+1);
        assert_eq!(f.db.load_blob_with_revision(f.id).await.unwrap().unwrap(),(bytes,f.rev+1));
    }

    #[tokio::test]
    async fn route_requires_current_session_revision_and_enforces_size() {
        let f=fixture().await;
        assert_eq!(put(&f,"missing",Some(f.rev),vec![1]).await.status(),StatusCode::UNAUTHORIZED);
        assert_eq!(put(&f,TOKEN,None,vec![1]).await.status(),StatusCode::BAD_REQUEST);
        assert_eq!(put(&f,TOKEN,Some(f.rev),vec![1;MAX_SAVE_BYTES+1]).await.status(),StatusCode::PAYLOAD_TOO_LARGE);
        assert_eq!(f.db.load_blob_with_revision(f.id).await.unwrap().unwrap(),(b"initial".to_vec(),f.rev));
    }

    // Polling the stream proves the first admission completed; no sleeps or
    // guesses about DB scheduling. The same save handler is used by the route.
    async fn paused(f: &Fixture) -> (oneshot::Sender<()>,tokio::task::JoinHandle<Result<Response,Rejection>>) {
        let (admit, admitted) = oneshot::channel();
        let (release, resume) = oneshot::channel();
        let stream = futures::stream::once(async move {
            let _ = admit.send(());
            resume.await.unwrap();
            Ok::<_,warp::Error>(Bytes::from_static(b"late"))
        });
        let (db,id,rev)=(f.db.clone(),f.id,f.rev);
        let writer=tokio::spawn(save(id,Some(TOKEN.to_owned()),db,Some(rev),stream));
        tokio::time::timeout(Duration::from_secs(5),admitted).await.unwrap().unwrap();
        (release,writer)
    }

    #[tokio::test]
    async fn stale_stream_cannot_follow_user_into_another_group() {
        let f=fixture().await;
        let (resume,writer)=paused(&f).await;
        {
            let _gate=tokio::time::timeout(Duration::from_secs(5),crate::access_gate().write()).await.unwrap();
            f.db.move_workspace_to_group(&f.ws,f.other).await.unwrap();
        }
        resume.send(()).unwrap();
        assert!(writer.await.unwrap().unwrap_err().find::<Forbidden>().is_some());
        assert_eq!(f.db.load_blob_with_revision(f.id).await.unwrap().unwrap(),(b"initial".to_vec(),f.rev));
    }

    #[tokio::test]
    async fn session_removed_while_receiving_cannot_commit() {
        let f=fixture().await;
        let (resume,writer)=paused(&f).await;
        f.db.delete_session(TOKEN).await.unwrap();
        f.db.create_session("replacement",f.user,now_secs()+3600).await.unwrap();
        resume.send(()).unwrap();
        assert!(writer.await.unwrap().unwrap_err().find::<Unauthorized>().is_some());
        assert_eq!(f.db.load_blob_with_revision(f.id).await.unwrap().unwrap(),(b"initial".to_vec(),f.rev));
    }

    #[tokio::test]
    async fn no_length_stream_is_accepted_and_oversized_tail_is_not() {
        let f=fixture().await;
        let stream=futures::stream::iter([Bytes::from_static(b"a"),Bytes::from_static(b"b")]
            .into_iter().map(Ok::<_,warp::Error>));
        assert_eq!(save(f.id,Some(TOKEN.into()),f.db.clone(),Some(f.rev),stream).await.unwrap().status(), StatusCode::OK);
        let stream=futures::stream::iter([Bytes::from(vec![0;MAX_SAVE_BYTES]),Bytes::from_static(b"x")]
            .into_iter().map(Ok::<_,warp::Error>));
        assert_eq!(save(f.id,Some(TOKEN.into()),f.db.clone(),Some(f.rev+1),stream).await.unwrap().status(),StatusCode::PAYLOAD_TOO_LARGE);
        assert_eq!(f.db.load_blob_with_revision(f.id).await.unwrap().unwrap(),(b"ab".to_vec(),f.rev+1));
    }
}
