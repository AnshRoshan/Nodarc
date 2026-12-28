//! Basic tests for real-time collaboration.

use std::time::Duration;

use anyhow::Result;
use common::*;
use log::info;
use operational_transform::OperationSeq;
use rustpad_server::server;
use serde_json::json;
use tokio::time;

pub mod common;

#[tokio::test]
async fn test_single_operation() -> Result<()> {
    pretty_env_logger::try_init().ok();
    let config = sqlite_config(1).await;
    seed_doc(&config, "foobar").await;
    let filter = server(config);

    expect_text(&filter, "foobar", "").await;

    let mut client = connect(&filter, "foobar").await?;
    let msg = client.recv().await?;
    assert_eq!(msg, json!({ "Identity": 0 }));

    let mut operation = OperationSeq::default();
    operation.insert("hello");
    let msg = json!({
        "Edit": {
            "revision": 0,
            "operation": operation
        }
    });
    info!("sending ClientMsg {}", msg);
    client.send(&msg).await;

    let msg = client.recv().await?;
    assert_eq!(
        msg,
        json!({
            "History": {
                "start": 1,
                "operations": [
                    { "id": 0, "operation": ["hello"] }
                ]
            }
        })
    );

    expect_text(&filter, "foobar", "hello").await;
    Ok(())
}

#[tokio::test]
async fn test_invalid_operation() -> Result<()> {
    pretty_env_logger::try_init().ok();
    let config = sqlite_config(1).await;
    seed_doc(&config, "foobar").await;
    let filter = server(config);

    expect_text(&filter, "foobar", "").await;

    let mut client = connect(&filter, "foobar").await?;
    let msg = client.recv().await?;
    assert_eq!(msg, json!({ "Identity": 0 }));
    // The joiner is replayed the persisted document's baseline before anything
    // else; take it explicitly, because the client below is never answered.
    assert_eq!(
        client.recv_frame().await?,
        json!({
            "History": {
                "start": 0,
                "operations": [{ "id": u64::MAX as usize, "operation": [] }]
            }
        })
    );

    let mut operation = OperationSeq::default();
    // A document that has never been edited still holds that one baseline
    // operation, so revision 1 is the current revision and this edit is the one
    // the server rejects: it reaches past the end of an empty document.
    operation.retain(5);
    operation.delete(3);
    let msg = json!({
        "Edit": {
            "revision": 1,
            "operation": operation
        }
    });
    info!("sending ClientMsg {}", msg);
    client.send(&msg).await;

    client.recv_closed().await?;
    Ok(())
}

#[tokio::test]
async fn test_concurrent_transform() -> Result<()> {
    pretty_env_logger::try_init().ok();
    let config = sqlite_config(1).await;
    seed_doc(&config, "foobar").await;
    let filter = server(config);

    // Connect the first client
    let mut client = connect(&filter, "foobar").await?;
    let msg = client.recv().await?;
    assert_eq!(msg, json!({ "Identity": 0 }));

    // Insert the first operation
    let mut operation = OperationSeq::default();
    operation.insert("hello");
    let msg = json!({
        "Edit": {
            "revision": 0,
            "operation": operation
        }
    });
    info!("sending ClientMsg {}", msg);
    client.send(&msg).await;

    let msg = client.recv().await?;
    assert_eq!(
        msg,
        json!({
            "History": {
                "start": 1,
                "operations": [
                    { "id": 0, "operation": ["hello"] }
                ]
            }
        })
    );

    // Insert the second operation
    let mut operation = OperationSeq::default();
    operation.retain(2);
    operation.delete(1);
    operation.insert("n");
    operation.retain(2);
    let msg = json!({
        "Edit": {
            "revision": 2,
            "operation": operation
        }
    });
    info!("sending ClientMsg {}", msg);
    client.send(&msg).await;

    let msg = client.recv().await?;
    assert_eq!(
        msg,
        json!({
            "History": {
                "start": 2,
                "operations": [
                    { "id": 0, "operation": [2, "n", -1, 2] }
                ]
            }
        })
    );
    expect_text(&filter, "foobar", "henlo").await;

    // Connect the second client
    let mut client2 = connect(&filter, "foobar").await?;
    let msg = client2.recv().await?;
    assert_eq!(msg, json!({ "Identity": 1 }));

    // Insert a concurrent operation before seeing the existing history
    time::sleep(Duration::from_millis(50)).await;
    let mut operation = OperationSeq::default();
    operation.insert("~rust~");
    let msg = json!({
        "Edit": {
            "revision": 0,
            "operation": operation
        }
    });
    info!("sending ClientMsg {}", msg);
    client2.send(&msg).await;

    // Receive the existing history: the persisted document's baseline
    // operation, then both edits the first client made.
    let msg = client2.recv().await?;
    assert_eq!(
        msg,
        json!({
            "History": {
                "start": 0,
                "operations": [
                    { "id": u64::MAX as usize, "operation": [] },
                    { "id": 0, "operation": ["hello"] },
                    { "id": 0, "operation": [2, "n", -1, 2] }
                ]
            }
        })
    );

    // Expect to receive a transformed operation
    let transformed_op = json!({
        "History": {
            "start": 3,
            "operations": [
                { "id": 1, "operation": ["~rust~", 5] },
            ]
        }
    });

    // ... in the first client
    let msg = client.recv().await?;
    assert_eq!(msg, transformed_op);

    // ... and in the second client
    let msg = client2.recv().await?;
    assert_eq!(msg, transformed_op);

    expect_text(&filter, "foobar", "~rust~henlo").await;
    Ok(())
}

#[tokio::test]
async fn test_set_language() -> Result<()> {
    pretty_env_logger::try_init().ok();
    let config = sqlite_config(1).await;
    seed_doc(&config, "foobar").await;
    let filter = server(config);

    let mut client = connect(&filter, "foobar").await?;
    let msg = client.recv().await?;
    assert_eq!(msg, json!({ "Identity": 0 }));

    let msg = json!({ "SetLanguage": "javascript" });
    client.send(&msg).await;

    let msg = client.recv().await?;
    assert_eq!(msg, json!({ "Language": "javascript" }));

    let mut client2 = connect(&filter, "foobar").await?;
    let msg = client2.recv().await?;
    assert_eq!(msg, json!({ "Identity": 1 }));
    let msg = client2.recv().await?;
    assert_eq!(msg, json!({ "Language": "javascript" }));

    let msg = json!({ "SetLanguage": "python" });
    client2.send(&msg).await;

    let msg = client.recv().await?;
    assert_eq!(msg, json!({ "Language": "python" }));
    let msg = client2.recv().await?;
    assert_eq!(msg, json!({ "Language": "python" }));

    expect_text(&filter, "foobar", "").await;
    Ok(())
}


#[tokio::test]
async fn session_revocation_closes_only_its_text_and_board_connections() -> Result<()> {
    // Two real browser-protocol sessions of the same ordinary member, sharing
    // both a live document and board. Revocation must not kill either hub.
    let config = sqlite_config(1).await;
    let db = config.database.clone().unwrap();
    let org = db.create_org("Example", "session-collaboration", 1).await?;
    db.create_user_if_absent("fixture-editor", "Editor", "test-hash", "user", Some(org.id)).await?;
    let member = db.get_user_by_email("fixture-editor").await?.unwrap();
    let group = db.create_group(org.id, "Team", member.id, 1, "group").await?;
    let ws = db.create_workspace(group.id, "Work", member.id, 1).await?;
    db.create_file(ws.id, "note.md", "lease-note", "text", None, 1).await?;
    let board = db.create_file(ws.id, "diagram.excalidraw", "lease-board", "text", None, 1).await?;
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)?.as_secs() as i64;
    let leaving_token = format!("{:032x}{:032x}", rand::random::<u128>(), rand::random::<u128>());
    let keeping_token = format!("{:032x}{:032x}", rand::random::<u128>(), rand::random::<u128>());
    db.create_session(&leaving_token, member.id, now + 3600).await?;
    db.create_session(&keeping_token, member.id, now + 3600).await?;
    let leaving_cookie = format!("authpad_session={leaving_token}");
    let keeping_cookie = format!("authpad_session={keeping_token}");
    let text_path = "/api/socket/lease-note";
    let board_path = format!("/api/board-socket/{}", board.id);
    let filter = server(config);

    let mut leaving_text = connect_with_cookie(&filter, text_path, &leaving_cookie).await?;
    assert_eq!(leaving_text.recv_frame().await?, json!({"Identity": 0}));
    assert!(leaving_text.recv_frame().await?.get("History").is_some());
    let mut keeping_text = connect_with_cookie(&filter, text_path, &keeping_cookie).await?;
    assert_eq!(keeping_text.recv_frame().await?, json!({"Identity": 1}));
    assert!(keeping_text.recv_frame().await?.get("History").is_some());

    let mut leaving_board = connect_with_cookie(&filter, &board_path, &leaving_cookie).await?;
    assert_eq!(leaving_board.recv_frame().await?, json!({"Identity": 1}));
    assert!(leaving_board.recv_frame().await?.get("Snapshot").is_some());
    assert!(leaving_board.recv_frame().await?.get("User").is_some());
    let mut keeping_board = connect_with_cookie(&filter, &board_path, &keeping_cookie).await?;
    assert_eq!(keeping_board.recv_frame().await?, json!({"Identity": 2}));
    assert!(keeping_board.recv_frame().await?.get("Snapshot").is_some());
    assert!(keeping_board.recv_frame().await?.get("User").is_some());
    assert!(leaving_board.recv_frame().await?.get("User").is_some());

    let signed_out = warp::test::request().method("POST").path("/api/logout")
        .header("cookie", &leaving_cookie).reply(&filter).await;
    assert_eq!(signed_out.status(), 200);
    // No interaction or polling by the clients is necessary. Idle sockets
    // close on their own; allow the documented verification budget plus slack.
    time::timeout(Duration::from_secs(15), async {
        tokio::try_join!(leaving_text.recv_closed(), leaving_board.recv_closed())
    }).await??;

    let denied = warp::test::request().path("/api/text/lease-note")
        .header("cookie", &leaving_cookie).reply(&filter).await;
    assert_eq!(denied.status(), 401);
    assert!(connect_with_cookie(&filter, text_path, &leaving_cookie).await.is_err());
    assert!(connect_with_cookie(&filter, &board_path, &leaving_cookie).await.is_err());

    let mut operation = OperationSeq::default();
    operation.insert("still collaborating");
    keeping_text.send(&json!({"Edit": {"revision": 1, "operation": operation}})).await;
    let history = time::timeout(Duration::from_secs(5), keeping_text.recv()).await??;
    assert_eq!(history["History"]["start"], 1);
    let text = warp::test::request().path("/api/text/lease-note")
        .header("cookie", &keeping_cookie).reply(&filter).await;
    assert_eq!(text.status(), 200);
    assert_eq!(text.body(), "still collaborating");
    let scene = json!({"elements": []});
    keeping_board.send(&json!({"Scene": scene})).await;
    let echoed = time::timeout(Duration::from_secs(5), async {
        loop {
            let message = keeping_board.recv_frame().await?;
            if message.get("Scene").is_some() {
                break Ok::<_, anyhow::Error>(message);
            }
        }
    }).await??;
    assert_eq!(echoed["Scene"]["scene"], scene);

    // Simulate expiry of the second session using the actual storage row, not
    // a socket cache invalidation. A fresh read must catch it even when the
    // original handshake captured a later expiry. The surviving live state
    // and content are not destroyed when the second cookie also expires.
    sqlx::query("UPDATE session SET expires_at=0 WHERE token_digest=?")
        .bind({ use sha2::{Digest, Sha256}; format!("{:x}", Sha256::digest(keeping_token.as_bytes())) }).execute(db.write()).await?;
    time::timeout(Duration::from_secs(15), async {
        tokio::try_join!(keeping_text.recv_closed(), keeping_board.recv_closed())
    }).await??;
    let replacement = root_cookie(&filter).await;
    let text = warp::test::request().path("/api/text/lease-note")
        .header("cookie", replacement).reply(&filter).await;
    assert_eq!(text.status(), 200);
    assert_eq!(text.body(), "still collaborating");
    Ok(())
}
