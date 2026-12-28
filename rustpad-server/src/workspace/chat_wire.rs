//! Bound chat POST/PATCH wire bodies before JSON parsing or decryption.
use super::err;
use bytes::Buf;
use futures::{Stream, TryStreamExt};
use warp::{http::StatusCode, reply::Response};

// Message text is capped at 8,000 UTF-8 bytes. Worst-case JSON escaping
// can expand each byte to six ASCII characters, before GCM's tag and
// base64 encoding. 128 KiB comfortably accommodates that valid envelope.
pub(super) const MAX_CHAT_WIRE_BYTES: usize = 128 * 1024;

fn too_large() -> Response {
    err(StatusCode::PAYLOAD_TOO_LARGE, "chat request body is too large")
}

pub(super) async fn collect<S, B>(
    declared_length: Option<u64>,
    body: S,
) -> Result<Vec<u8>, Response>
where
    S: Stream<Item = Result<B, warp::Error>> + Send,
    B: Buf + Send,
{
    // Reject a known oversized request without polling its body at all.
    // Content-Length may be absent (e.g. a streaming or proxied request),
    // so independently enforce the actual received bytes.
    if declared_length.is_some_and(|n| n > MAX_CHAT_WIRE_BYTES as u64) {
        return Err(too_large());
    }
    futures::pin_mut!(body);
    let mut raw = Vec::new();
    loop {
        match body.try_next().await {
            Ok(None) => return Ok(raw),
            Err(_) => return Err(err(StatusCode::BAD_REQUEST, "incomplete chat request body")),
            Ok(Some(mut chunk)) => {
                if chunk.remaining() > MAX_CHAT_WIRE_BYTES - raw.len() {
                    return Err(too_large());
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
}
