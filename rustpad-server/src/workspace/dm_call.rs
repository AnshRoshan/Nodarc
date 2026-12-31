//! Explicitly accepted 1:1 voice-call signaling for current same-org DMs.
//! This registry carries transient SDP/ICE only. No media, recording, call
//! history, federation or external ICE service. Independent of file transfer.

use super::{epk_header, err, now_secs, polls::no_store, with_db};
use crate::{auth::{DatabaseBusy, Forbidden, Unauthorized, SESSION_COOKIE}, crypto, database::Database};
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{borrow::Cow, collections::{HashMap, VecDeque}, sync::Arc, time::Duration};
use tokio::{sync::Mutex, time::Instant};
use warp::{http::StatusCode, reply::Response, Filter, Rejection};

const CONSENT: &str = "direct-voice-ip-v1";
const RING_SECS: u64 = 60;
const CALL_SECS: u64 = 3600;
const HEARTBEAT_SECS: u64 = 20;
const MAX_CALLS: usize = 64;
const MAX_BODY: u64 = 64 * 1024;
const MAX_SDP: usize = 16 * 1024;
const MAX_CANDIDATE: usize = 2 * 1024;
const MAX_EVENTS: usize = 64;
const MAX_SIGNAL_BYTES: usize = 64 * 1024;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Query { with: i64, org: Option<i64> }

#[derive(Deserialize)]
#[serde(tag="action",rename_all="snake_case",deny_unknown_fields)]
enum Action {
    Invite { consent: String },
    Accept { id: String, consent: String },
    Decline { id: String },
    Cancel { id: String },
    Hangup { id: String },
    Poll { id: String, cursor: u32 },
    Signal { id: String, kind: Kind, payload: String },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all="snake_case")]
enum Kind { Offer, Answer, Candidate }

// The existing browser sends simple JSON.stringify output containing two
// canonical base64 strings. A borrowed, exact schema rejects any other field
// or value type, as well as non-borrowable escaped string representations.
// No general-purpose object tree or unconstrained user-selected type.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct VoiceEnvelope<'a> { iv: &'a str, ct: &'a str }

fn valid_call_id(id: &str) -> bool {
    id.len()==64 && id.bytes().all(|b|b.is_ascii_digit()||(b'a'..=b'f').contains(&b))
}

impl Action {
    // Defense in depth after bounded typed parsing, before call state mutation.
    // Full signal grammar and phase/participant checks still apply later.
    fn valid_fields(&self) -> bool {
        match self {
            Self::Invite{consent} => consent==CONSENT,
            Self::Accept{id,consent} => valid_call_id(id)&&consent==CONSENT,
            Self::Decline{id}|Self::Cancel{id}|Self::Hangup{id} => valid_call_id(id),
            Self::Poll{id,cursor} => valid_call_id(id)&&(*cursor as usize)<=MAX_EVENTS,
            Self::Signal{id,kind,payload} => valid_call_id(id)&&!payload.is_empty()&&
                payload.len()<=match kind { Kind::Offer|Kind::Answer=>MAX_SDP, Kind::Candidate=>MAX_CANDIDATE },
        }
    }
}

/// Only called after the current session, expected viewer, and same-org DM
/// context have been resolved. Validate actual byte lengths at the parse
/// boundaries (not merely the HTTP Content-Length header). Keep the existing
/// encrypted `{iv,ct}` wire and shared AES-GCM implementation. If an EPK was
/// supplied, any bad envelope or failed authentication is an error, never a
/// fallback to plaintext. The pre-existing no-EPK typed dev path is unchanged.
fn decode_call_action(epk: &Option<String>, body: &[u8]) -> Option<Action> {
    if body.is_empty() || body.len()>MAX_BODY as usize { return None; }
    let clear: Cow<'_, [u8]> = match epk {
        Some(epk) => {
            // Bound the SEC1 key before decoding. The normal browser sends
            // uncompressed P-256; retain the existing compressed form too.
            let epk=epk.trim();
            if !matches!(epk.len(),44|88) { return None; }
            let key=B64.decode(epk).ok()?;
            let sec1=match key.len() {65=>key[0]==4,33=>matches!(key[0],2|3),_=>false};
            if !sec1 { return None; }
            let envelope: VoiceEnvelope<'_>=serde_json::from_slice(body).ok()?;
            if envelope.iv.len()!=16 || envelope.ct.len()<24 || envelope.ct.len()>MAX_BODY as usize {
                return None;
            }
            let nonce=B64.decode(envelope.iv).ok()?;
            if nonce.len()!=12 {return None;}
            let ciphertext=B64.decode(envelope.ct).ok()?;
            if ciphertext.len()<16 || ciphertext.len()>MAX_BODY as usize {return None;}
            // The shared primitive independently checks the curve point,
            // nonce, and GCM authentication; this endpoint adds a stricter
            // shape and byte limits before calling it.
            Cow::Owned(crypto::keys().open(epk,&crypto::Envelope{
                iv:envelope.iv.to_owned(), ct:envelope.ct.to_owned(),
            })?)
        }
        None => Cow::Borrowed(body),
    };
    if clear.is_empty() || clear.len()>MAX_BODY as usize { return None; }
    let action: Action=serde_json::from_slice(clear.as_ref()).ok()?;
    action.valid_fields().then_some(action)
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
struct Pair { org: i64, low: i64, high: i64 }
struct Context { actor: i64, peer: i64, pair: Pair }

#[derive(sqlx::FromRow)]
struct Actor { id: i64, role: String, org_id: Option<i64> }

fn denied() -> Rejection { warp::reject::custom(Forbidden) }
fn busy(e: anyhow::Error) -> Rejection { warp::reject::custom(DatabaseBusy(e)) }
fn invalid() -> Response { no_store(err(StatusCode::BAD_REQUEST,"invalid voice call request")) }
fn conflict() -> Response { no_store(err(StatusCode::CONFLICT,"call unavailable or action out of order")) }
fn response(epk: &Option<String>, value: Value) -> Response { no_store(crypto::seal_reply(epk,&value)) }
fn empty(epk: &Option<String>) -> Response { response(epk,json!({"call":null})) }

// Same current DM scope policy as the direct-file signaling route. Resolve
// fresh minimal identity by session digest; never store a raw bearer token.
async fn resolve_actor(db: &Database, digest: &str) -> Result<Option<Actor>, Rejection> {
    sqlx::query_as("SELECT u.id,u.role,u.org_id FROM session s JOIN users u ON u.id=s.user_id
        WHERE s.token_digest=? AND s.expires_at>CAST(strftime('%s','now') AS INTEGER)")
        .bind(digest).fetch_optional(db.read_only()).await.map_err(|e|busy(e.into()))
}
async fn current_member(db: &Database, org: i64, id: i64) -> Result<bool, Rejection> {
    sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM users WHERE id=? AND org_id=? AND role IN ('user','admin'))")
        .bind(id).bind(org).fetch_one(db.read_only()).await.map_err(|e|busy(e.into()))
}
fn in_org(user: &Actor, org: i64) -> bool {
    user.org_id==Some(org) && matches!(user.role.as_str(),"user"|"admin")
}
async fn context(db: &Database, digest: &str, query: &Query, expected: Option<i64>) -> Result<Context, Rejection> {
    let user=resolve_actor(db,digest).await?.ok_or_else(||warp::reject::custom(Unauthorized))?;
    if expected!=Some(user.id) { return Err(denied()); }
    let org=user.org_id.filter(|&org|in_org(&user,org)).ok_or_else(denied)?;
    if query.with<=0 || query.with==user.id || query.org.is_some_and(|requested|requested!=org)
        || db.get_org(org).await.map_err(busy)?.is_none() || !current_member(db,org,query.with).await? {
        return Err(denied());
    }
    Ok(Context{actor:user.id,peer:query.with,pair:Pair{org,low:user.id.min(query.with),high:user.id.max(query.with)}})
}
fn random_id() -> String {
    let mut bytes=[0u8;32]; rand::thread_rng().fill_bytes(&mut bytes);
    bytes.iter().map(|b|format!("{b:02x}")).collect()
}

// This is a deliberately narrow signaling envelope, not an SDP parser or a
// guarantee of a connection. The browser remains responsible for SDP/ICE
// validation. Voice only: one secure audio m-line, multiplexed RTCP, host UDP.
fn host_udp_candidate(value: &str) -> bool {
    if value.len()>MAX_CANDIDATE || value.chars().any(char::is_control) {return false;}
    let fields:Vec<&str>=value.split_ascii_whitespace().collect();
    fields.len()>=8 && fields[0].strip_prefix("candidate:").is_some_and(|v|!v.is_empty())
        && fields[1]=="1" && fields[2].eq_ignore_ascii_case("udp")
        && fields[3].parse::<u32>().is_ok() && !fields[4].is_empty()
        && fields[5].parse::<u16>().is_ok_and(|port|port>0)
        && fields[6]=="typ" && fields[7]=="host"
}
fn sha256_fingerprint(value:&str)->bool {
    let mut parts=value.split_ascii_whitespace();
    let Some(algorithm)=parts.next()else{return false;};
    let Some(hash)=parts.next()else{return false;};
    if !algorithm.eq_ignore_ascii_case("sha-256")||parts.next().is_some(){return false;}
    let octets:Vec<&str>=hash.split(':').collect();
    octets.len()==32&&octets.iter().all(|v|v.len()==2&&v.bytes().all(|b|b.is_ascii_hexdigit()))
}
fn valid_sdp(value: &str) -> bool {
    if value.len()>MAX_SDP || value.chars().any(|c|c.is_control()&&!matches!(c,'\r'|'\n'|'\t'))
        || !(value.starts_with("v=0\r\n")||value.starts_with("v=0\n")) {return false;}
    let mut media=0; let mut mux=false; let mut fingerprint=false;
    for line in value.lines() {
        let lower=line.to_ascii_lowercase();
        if (lower.starts_with("m=")&&!line.starts_with("m=")) ||
           (lower.starts_with("a=candidate:")&&!line.starts_with("a=candidate:")) ||
           (lower.starts_with("a=fingerprint:")&&!line.starts_with("a=fingerprint:")) ||
           matches!(lower.trim(),"a=sendonly"|"a=recvonly"|"a=inactive") {return false;}
        if let Some(section)=line.strip_prefix("m=") {
            let fields:Vec<&str>=section.split_ascii_whitespace().collect();
            if fields.len()<4 || fields[0]!="audio" || !fields[1].parse::<u16>().is_ok_and(|p|p>0)
                || fields[2]!="UDP/TLS/RTP/SAVPF" || !fields[3..].iter().all(|f|f.parse::<u8>().is_ok()) {return false;}
            media+=1;
        }
        if line=="a=rtcp-mux" {mux=true;}
        if let Some(value)=line.strip_prefix("a=fingerprint:") {
            if !sha256_fingerprint(value){return false;}
            fingerprint=true;
        }
        if let Some(candidate)=line.strip_prefix("a=candidate:") {
            if !host_udp_candidate(&format!("candidate:{candidate}")) {return false;}
        }
    }
    media==1&&mux&&fingerprint
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields,rename_all="camelCase")]
struct Candidate { candidate: String, sdp_mid: Option<String>, sdp_m_line_index: Option<u16>, username_fragment: Option<String> }
fn valid_signal(kind: Kind,payload: &str) -> bool {
    if matches!(kind,Kind::Offer|Kind::Answer) {return valid_sdp(payload);}
    payload.len()<=MAX_CANDIDATE && serde_json::from_str::<Candidate>(payload).ok().is_some_and(|c|
        host_udp_candidate(&c.candidate) && (c.sdp_mid.is_some()||c.sdp_m_line_index.is_some())
        && c.sdp_mid.as_deref().is_none_or(|v|!v.is_empty()&&v.len()<=64&&!v.chars().any(char::is_control))
        && c.sdp_m_line_index.is_none_or(|v|v==0)
        && c.username_fragment.as_deref().is_none_or(|v|v.len()<=256&&!v.chars().any(char::is_control)))
}

#[derive(Clone,Serialize)]
struct Event { seq: u32, kind: Kind, payload: String }
#[derive(Default)]
struct Mailbox { queue: VecDeque<Event>, bytes: usize, emitted: u32, acknowledged: u32, delivered: u32 }
impl Mailbox {
    fn push(&mut self,kind: Kind,payload: String)->bool {
        if self.emitted as usize>=MAX_EVENTS || self.queue.len()>=MAX_EVENTS || self.bytes+payload.len()>MAX_SIGNAL_BYTES {return false;}
        self.emitted+=1; self.bytes+=payload.len(); self.queue.push_back(Event{seq:self.emitted,kind,payload});true
    }
    fn poll(&mut self,cursor:u32)->Option<(Vec<Event>,u32)> {
        if cursor<self.acknowledged||cursor>self.delivered {return None;}
        while self.queue.front().is_some_and(|e|e.seq<=cursor) {
            if let Some(event)=self.queue.pop_front(){self.bytes-=event.payload.len();}
        }
        self.acknowledged=cursor;
        let latest=self.queue.back().map_or(cursor,|e|e.seq);self.delivered=self.delivered.max(latest);
        Some((self.queue.iter().cloned().collect(),latest))
    }
}
struct Call {
    id: String,caller: i64,callee: i64,caller_digest: String,callee_digest: Option<String>,
    expires: Instant,expires_at: i64,caller_seen: Instant,callee_seen: Instant,
    offer_sent: bool,answer_sent: bool,to_caller: Mailbox,to_callee: Mailbox,
}
impl Call {
    fn accepted(&self)->bool{self.callee_digest.is_some()}
    fn involves(&self,id:i64)->bool{self.caller==id||self.callee==id}
    fn bound(&self,actor:i64,digest:&str)->bool {
        if actor==self.caller {return digest==self.caller_digest;}
        actor==self.callee&&self.callee_digest.as_deref().is_none_or(|v|v==digest)
    }
    fn alive(&self,now:Instant)->bool {
        now<self.expires&&(!self.accepted()||(
            now.saturating_duration_since(self.caller_seen)<Duration::from_secs(HEARTBEAT_SECS)&&
            now.saturating_duration_since(self.callee_seen)<Duration::from_secs(HEARTBEAT_SECS)))
    }
    async fn live_scope(&self,db:&Database,org:i64)->Result<bool,Rejection> {
        if !resolve_actor(db,&self.caller_digest).await?.is_some_and(|u|u.id==self.caller&&in_org(&u,org))
            || !current_member(db,org,self.callee).await? {return Ok(false);}
        if let Some(digest)=&self.callee_digest {
            if !resolve_actor(db,digest).await?.is_some_and(|u|u.id==self.callee&&in_org(&u,org)) {return Ok(false);}
        }
        Ok(true)
    }
    fn view(&self,actor:i64,events:Vec<Event>,cursor:u32)->Value {
        json!({"call":{"id":self.id,"role":if actor==self.caller{"caller"}else{"callee"},
            "state":if self.accepted(){"accepted"}else{"ringing"},"mode":"voice",
            "expires_at":self.expires_at,"events":events,"next_cursor":cursor}})
    }
    fn accept(&mut self,digest:String){let now=Instant::now();self.callee_digest=Some(digest);self.caller_seen=now;self.callee_seen=now;self.expires=now+Duration::from_secs(CALL_SECS);self.expires_at=now_secs()+CALL_SECS as i64;}
    fn poll(&mut self,actor:i64,cursor:u32)->Option<Value> {
        if !self.accepted(){return None;}
        let now=Instant::now();let (events,cursor)=if actor==self.caller{let result=self.to_caller.poll(cursor)?;self.caller_seen=now;result}else{let result=self.to_callee.poll(cursor)?;self.callee_seen=now;result};
        Some(self.view(actor,events,cursor))
    }
    fn signal(&mut self,actor:i64,kind:Kind,payload:String)->bool {
        if !self.accepted()||!valid_signal(kind,&payload){return false;}
        let caller=actor==self.caller;
        match kind {
            Kind::Offer if caller&&!self.offer_sent=>{
                if !self.to_callee.push(kind,payload){return false;}self.offer_sent=true;true
            }
            Kind::Answer if !caller&&self.offer_sent&&!self.answer_sent=>{
                if !self.to_caller.push(kind,payload){return false;}self.answer_sent=true;true
            }
            Kind::Candidate if caller&&self.offer_sent=>self.to_callee.push(kind,payload),
            Kind::Candidate if !caller&&self.answer_sent=>self.to_caller.push(kind,payload),
            _=>false,
        }
    }
}
type Registry=Arc<Mutex<HashMap<Pair,Call>>>;
fn prune(registry:&mut HashMap<Pair,Call>) {let now=Instant::now();registry.retain(|_,call|call.alive(now));}
async fn refresh_pair(registry:&mut HashMap<Pair,Call>,db:&Database,pair:Pair)->Result<(),Rejection> {
    prune(registry);
    if let Some(call)=registry.get(&pair){if !call.live_scope(db,pair.org).await?||!call.alive(Instant::now()){registry.remove(&pair);}}
    Ok(())
}
async fn status(query:Query,cookie:Option<String>,db:Database,registry:Registry,expected:Option<i64>,epk:Option<String>)->Result<Response,Rejection> {
    let digest=crate::auth::session_token_digest(&cookie.ok_or_else(||warp::reject::custom(Unauthorized))?);
    let mut registry=registry.lock().await;let _access=crate::access_gate().read().await;
    let ctx=context(&db,&digest,&query,expected).await?;refresh_pair(&mut registry,&db,ctx.pair).await?;
    Ok(match registry.get(&ctx.pair){Some(call) if call.bound(ctx.actor,&digest)=>response(&epk,call.view(ctx.actor,vec![],0)),_=>empty(&epk)})
}
async fn mutate(query:Query,cookie:Option<String>,db:Database,registry:Registry,expected:Option<i64>,epk:Option<String>,marker:String,body:bytes::Bytes)->Result<Response,Rejection> {
    if marker!="1"{return Err(denied());}
    let digest=crate::auth::session_token_digest(&cookie.ok_or_else(||warp::reject::custom(Unauthorized))?);
    // Match the existing direct-transfer lock order: don't wait for registry
    // availability while holding a shared authorization gate.
    let mut registry=registry.lock().await;let _access=crate::access_gate().read().await;
    let ctx=context(&db,&digest,&query,expected).await?;
    let Some(action)=decode_call_action(&epk,&body)else{return Ok(invalid());};
    refresh_pair(&mut registry,&db,ctx.pair).await?;
    match action {
        Action::Invite{consent}=>{
            if consent!=CONSENT{return Ok(invalid());}
            // One ringing or accepted call per participant (including glare),
            // and a bounded registry. No queue of invitations or auto-answer.
            if registry.len()>=MAX_CALLS||registry.values().any(|c|c.involves(ctx.actor)||c.involves(ctx.peer)){return Ok(conflict());}
            let now=Instant::now();let call=Call{id:random_id(),caller:ctx.actor,callee:ctx.peer,caller_digest:digest,callee_digest:None,
                expires:now+Duration::from_secs(RING_SECS),expires_at:now_secs()+RING_SECS as i64,caller_seen:now,callee_seen:now,
                offer_sent:false,answer_sent:false,to_caller:Mailbox::default(),to_callee:Mailbox::default()};
            let view=call.view(ctx.actor,vec![],0);registry.insert(ctx.pair,call);Ok(response(&epk,view))
        }
        Action::Accept{id,consent}=>{
            if consent!=CONSENT{return Ok(invalid());}
            let Some(call)=registry.get_mut(&ctx.pair)else{return Ok(conflict());};
            if call.id!=id||call.callee!=ctx.actor||call.accepted(){return Ok(conflict());}
            call.accept(digest);Ok(response(&epk,call.view(ctx.actor,vec![],0)))
        }
        Action::Decline{id}=>{
            let Some(call)=registry.get(&ctx.pair)else{return Ok(conflict());};
            if call.id!=id||call.callee!=ctx.actor||call.accepted(){return Ok(conflict());}
            registry.remove(&ctx.pair);Ok(empty(&epk))
        }
        Action::Cancel{id}=>{
            let Some(call)=registry.get(&ctx.pair)else{return Ok(conflict());};
            if call.id!=id||call.caller!=ctx.actor||call.accepted()||!call.bound(ctx.actor,&digest){return Ok(conflict());}
            registry.remove(&ctx.pair);Ok(empty(&epk))
        }
        Action::Hangup{id}=>{
            let Some(call)=registry.get(&ctx.pair)else{return Ok(conflict());};
            if call.id!=id||!call.accepted()||!call.bound(ctx.actor,&digest){return Ok(conflict());}
            registry.remove(&ctx.pair);Ok(empty(&epk))
        }
        Action::Poll{id,cursor}=>{
            let Some(call)=registry.get_mut(&ctx.pair)else{return Ok(conflict());};
            if call.id!=id||!call.bound(ctx.actor,&digest){return Ok(conflict());}
            Ok(match call.poll(ctx.actor,cursor){Some(value)=>response(&epk,value),None=>conflict()})
        }
        Action::Signal{id,kind,payload}=>{
            let Some(call)=registry.get_mut(&ctx.pair)else{return Ok(conflict());};
            if call.id!=id||!call.bound(ctx.actor,&digest)||!call.signal(ctx.actor,kind,payload){return Ok(conflict());}
            Ok(response(&epk,json!({"ok":true})))
        }
    }
}
pub(super) fn routes(db:Database)->impl Filter<Extract=(Response,),Error=Rejection>+Clone {
    let registry:Registry=Default::default();let weak=Arc::downgrade(&registry);
    if let Ok(handle)=tokio::runtime::Handle::try_current(){handle.spawn(async move{
        let mut interval=tokio::time::interval(Duration::from_secs(2));interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop{interval.tick().await;let Some(registry)=weak.upgrade()else{break;};let mut guard=registry.lock().await;prune(&mut guard);}
    });}
    with_registry(db,registry)
}
fn with_registry(db:Database,registry:Registry)->impl Filter<Extract=(Response,),Error=Rejection>+Clone {
    let registry_filter=warp::any().map(move||registry.clone());
    let get=warp::path!("dm-call").and(warp::get()).and(warp::query::<Query>())
        .and(warp::cookie::optional(SESSION_COOKIE)).and(with_db(db.clone())).and(registry_filter.clone())
        .and(warp::header::optional::<i64>("x-cortex-call-viewer")).and(epk_header()).and_then(status);
    let post=warp::path!("dm-call").and(warp::post()).and(warp::query::<Query>())
        .and(warp::cookie::optional(SESSION_COOKIE)).and(with_db(db)).and(registry_filter)
        .and(warp::header::optional::<i64>("x-cortex-call-viewer")).and(epk_header())
        .and(warp::header::<String>("x-cortex-call-action")).and(warp::body::content_length_limit(MAX_BODY))
        .and(warp::body::bytes()).and_then(mutate);
    get.or(post).unify().boxed()
}

#[cfg(test)]
mod tests {
    use super::*;
    struct Fixture {_file:tempfile::NamedTempFile,db:Database,registry:Registry,org:i64,outside:i64,alice:i64,bob:i64,carol:i64,foreign:i64,root:i64}
    async fn fixture()->Fixture {
        let file=tempfile::NamedTempFile::new().unwrap();let db=Database::new(&format!("sqlite://{}",file.path().display())).await.unwrap();
        let org=db.create_org("Fixture team","call-team",1).await.unwrap().id;
        let outside=db.create_org("Other team","call-other",1).await.unwrap().id;
        let mut ids=Vec::new();for(name,role,scope)in[("alice","user",Some(org)),("bob","user",Some(org)),("carol","admin",Some(org)),("foreign","user",Some(outside)),("root","root",None)] {
            db.create_user_if_absent(name,name,"fixture",role,scope).await.unwrap();let id=db.get_user_by_email(name).await.unwrap().unwrap().id;
            db.create_session(&format!("call-fixture-{name}"),id,now_secs()+3600).await.unwrap();ids.push(id);
        }
        db.create_session("call-fixture-bob-second",ids[1],now_secs()+3600).await.unwrap();
        Fixture{_file:file,db,registry:Default::default(),org,outside,alice:ids[0],bob:ids[1],carol:ids[2],foreign:ids[3],root:ids[4]}
    }
    async fn request(f:&Fixture,who:&str,viewer:i64,peer:i64,body:Option<Value>)->warp::http::Response<bytes::Bytes> {
        let mut req=warp::test::request().path(&format!("/dm-call?with={peer}&org={}",f.org))
            .header("cookie",format!("authpad_session=call-fixture-{who}")).header("x-cortex-call-viewer",viewer.to_string());
        if let Some(body)=body{req=req.method("POST").header("x-cortex-call-action","1").json(&body);}
        req.reply(&with_registry(f.db.clone(),f.registry.clone()).recover(crate::auth::handle_rejection)).await
    }
    fn data(response:warp::http::Response<bytes::Bytes>)->Value {
        assert_eq!(response.status(),StatusCode::OK,"{:?}",response.body());assert_eq!(&response.headers()["cache-control"],"no-store");serde_json::from_slice(response.body()).unwrap()
    }
    fn invite()->Value{json!({"action":"invite","consent":CONSENT})}
    fn accept(id:&str)->Value{json!({"action":"accept","id":id,"consent":CONSENT})}
    // Structural fixture only. These strings are never used by a real browser
    // or network; peer/browser integration tests remain a separate gate.
    fn audio()->&'static str{"v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=rtcp-mux\r\na=fingerprint:sha-256 00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00\r\na=sendrecv\r\n"}
    fn ice()->String{json!({"candidate":"candidate:fixture 1 udp 1 fixture.local 9 typ host","sdpMid":"0","sdpMLineIndex":0}).to_string()}
    fn signal(id:&str,kind:&str,payload:&str)->Value{json!({"action":"signal","id":id,"kind":kind,"payload":payload})}
    fn poll(id:&str,cursor:u32)->Value{json!({"action":"poll","id":id,"cursor":cursor})}

    fn fixture_epk(compressed: bool) -> String {
        use p256::elliptic_curve::sec1::ToEncodedPoint;
        let private = p256::SecretKey::random(&mut rand::thread_rng());
        B64.encode(private.public_key().to_encoded_point(compressed).as_bytes())
    }

    #[test]
    fn voice_request_decoder_accepts_normal_typed_encrypted_and_dev_shapes() {
        let raw = serde_json::to_vec(&invite()).unwrap();
        assert!(matches!(decode_call_action(&None,&raw),Some(Action::Invite{consent}) if consent==CONSENT));
        // Browser WebCrypto sends an uncompressed raw P-256 public key. The
        // previously accepted compressed form also remains compatible.
        for compressed in [false,true] {
            let epk=fixture_epk(compressed);
            assert_eq!(epk.len(),if compressed{44}else{88});
            let envelope=crypto::keys().seal(&epk,&raw).unwrap();
            assert_eq!(envelope.iv.len(),16);
            let body=serde_json::to_vec(&envelope).unwrap();
            assert!(matches!(decode_call_action(&Some(epk),&body),Some(Action::Invite{consent}) if consent==CONSENT));
        }
    }

    #[test]
    fn voice_request_decoder_checks_normal_wire_schema_and_sizes() {
        let id="a".repeat(64);
        for malformed in [
            json!({"action":"invite","consent":CONSENT,"extra":true}),
            json!({"action":"accept","id":"not a call ID","consent":CONSENT}),
            json!({"action":"poll","id":id,"cursor":MAX_EVENTS+1}),
            json!({"action":"signal","id":id,"kind":"offer","payload":"x".repeat(MAX_SDP+1)}),
        ] {
            assert!(decode_call_action(&None,&serde_json::to_vec(&malformed).unwrap()).is_none());
        }
        assert!(decode_call_action(&None,&[]).is_none());
        assert!(decode_call_action(&None,&vec![b' ';MAX_BODY as usize+1]).is_none());
        let epk=fixture_epk(false);let raw=serde_json::to_vec(&invite()).unwrap();
        let envelope=crypto::keys().seal(&epk,&raw).unwrap();
        // An EPK always selects the encrypted path; a plaintext body with
        // that header must not turn into a normal unencrypted request.
        assert!(decode_call_action(&Some(epk.clone()),&raw).is_none());
        let malformed=[
            json!({"iv":envelope.iv,"ct":envelope.ct,"extra":false}),
            json!({"iv":null,"ct":envelope.ct}),
            json!({"iv":"AA==","ct":envelope.ct}),
            json!({"iv":envelope.iv,"ct":""}),
        ];
        for value in malformed {
            assert!(decode_call_action(&Some(epk.clone()),&serde_json::to_vec(&value).unwrap()).is_none());
        }
        assert!(decode_call_action(&Some(String::new()),&serde_json::to_vec(&envelope).unwrap()).is_none());
    }

    #[tokio::test]
    async fn authenticated_encrypted_invitation_keeps_browser_wire_contract() {
        let f=fixture().await;
        let epk=fixture_epk(false);
        // Synthetic envelope using the shared symmetric ECDH/GCM primitive;
        // no external network or device is involved in this Warp test.
        let envelope=crypto::keys().seal(&epk,&serde_json::to_vec(&invite()).unwrap()).unwrap();
        let result=warp::test::request().method("POST")
            .path(&format!("/dm-call?with={}&org={}",f.bob,f.org))
            .header("cookie","authpad_session=call-fixture-alice")
            .header("x-cortex-call-viewer",f.alice.to_string())
            .header("x-cortex-call-action","1")
            .header("x-cortex-epk",epk.as_str())
            .json(&envelope)
            .reply(&with_registry(f.db.clone(),f.registry.clone()).recover(crate::auth::handle_rejection)).await;
        assert_eq!(result.status(),StatusCode::OK);
        assert_eq!(&result.headers()["cache-control"],"no-store");
        let encrypted:crypto::Envelope=serde_json::from_slice(result.body()).unwrap();
        let clear=crypto::keys().open(&epk,&encrypted).unwrap();
        let value:Value=serde_json::from_slice(&clear).unwrap();
        assert_eq!(value["call"]["state"],"ringing");
        assert_eq!(value["call"]["role"],"caller");
        assert_eq!(value["call"]["mode"],"voice");
        assert_eq!(data(request(&f,"bob",f.bob,f.alice,None).await)["call"]["id"],value["call"]["id"]);
    }

    #[tokio::test]
    async fn ordinary_call_consent_roles_and_bound_signaling() {
        let f=fixture().await;
        let no_call=json!({"call":null});
        assert_eq!(data(request(&f,"alice",f.alice,f.bob,None).await),no_call);
        let ringing=data(request(&f,"alice",f.alice,f.bob,Some(invite())).await);
        let id=ringing["call"]["id"].as_str().unwrap().to_owned();assert_eq!(id.len(),64);
        assert_eq!(ringing["call"]["role"],"caller");assert_eq!(ringing["call"]["state"],"ringing");assert_eq!(ringing["call"]["mode"],"voice");
        let incoming=data(request(&f,"bob",f.bob,f.alice,None).await);assert_eq!(incoming["call"]["role"],"callee");assert_eq!(incoming["call"]["id"],id);
        // No SDP mailbox or media negotiation before acceptance.
        assert_eq!(request(&f,"alice",f.alice,f.bob,Some(signal(&id,"offer",audio()))).await.status(),StatusCode::CONFLICT);
        assert_eq!(request(&f,"bob",f.bob,f.alice,Some(poll(&id,0))).await.status(),StatusCode::CONFLICT);
        // Distinguish decline and caller cancellation; both discard ephemeral state.
        assert_eq!(data(request(&f,"bob",f.bob,f.alice,Some(json!({"action":"decline","id":id}))).await),no_call);
        let ringing=data(request(&f,"alice",f.alice,f.bob,Some(invite())).await);let id=ringing["call"]["id"].as_str().unwrap().to_owned();
        assert_eq!(data(request(&f,"alice",f.alice,f.bob,Some(json!({"action":"cancel","id":id}))).await),no_call);
        assert_eq!(data(request(&f,"bob",f.bob,f.alice,None).await),no_call);
        let ringing=data(request(&f,"alice",f.alice,f.bob,Some(invite())).await);let id=ringing["call"]["id"].as_str().unwrap().to_owned();
        // One pending or accepted call per participant; no queued glare.
        assert_eq!(request(&f,"bob",f.bob,f.alice,Some(invite())).await.status(),StatusCode::CONFLICT);
        assert_eq!(request(&f,"alice",f.alice,f.carol,Some(invite())).await.status(),StatusCode::CONFLICT);
        let accepted=data(request(&f,"bob",f.bob,f.alice,Some(accept(&id))).await);assert_eq!(accepted["call"]["state"],"accepted");
        assert_eq!(data(request(&f,"bob-second",f.bob,f.alice,None).await),no_call);
        assert_eq!(data(request(&f,"alice",f.alice,f.bob,Some(signal(&id,"offer",audio()))).await),json!({"ok":true}));
        let delivered=data(request(&f,"bob",f.bob,f.alice,Some(poll(&id,0))).await);
        assert_eq!(delivered["call"]["next_cursor"],1);assert_eq!(delivered["call"]["events"][0]["kind"],"offer");
        data(request(&f,"bob",f.bob,f.alice,Some(signal(&id,"answer",audio()))).await);
        data(request(&f,"alice",f.alice,f.bob,Some(signal(&id,"candidate",&ice()))).await);
        data(request(&f,"bob",f.bob,f.alice,Some(signal(&id,"candidate",&ice()))).await);
        let delivered=data(request(&f,"alice",f.alice,f.bob,Some(poll(&id,0))).await);
        assert_eq!(delivered["call"]["events"][0]["kind"],"answer");assert_eq!(delivered["call"]["events"][1]["kind"],"candidate");
        let next=delivered["call"]["next_cursor"].as_u64().unwrap() as u32;
        assert_eq!(data(request(&f,"alice",f.alice,f.bob,Some(poll(&id,next))).await)["call"]["events"],json!([]));
        let delivered=data(request(&f,"bob",f.bob,f.alice,Some(poll(&id,1))).await);
        assert_eq!(delivered["call"]["events"][0]["kind"],"candidate");
        assert_eq!(data(request(&f,"alice",f.alice,f.bob,Some(json!({"action":"hangup","id":id}))).await),no_call);
        assert_eq!(data(request(&f,"bob",f.bob,f.alice,None).await),no_call);assert!(f.registry.lock().await.is_empty());
    }

    #[tokio::test]
    async fn call_expiry_and_current_session_scope_cleanup() {
        let f=fixture().await;let no_call=json!({"call":null});
        assert_eq!(request(&f,"alice",f.alice,f.foreign,None).await.status(),StatusCode::FORBIDDEN);
        assert_eq!(request(&f,"root",f.root,f.alice,None).await.status(),StatusCode::FORBIDDEN);
        let ringing=data(request(&f,"alice",f.alice,f.bob,Some(invite())).await);let id=ringing["call"]["id"].as_str().unwrap().to_owned();
        {let mut registry=f.registry.lock().await;registry.values_mut().next().unwrap().expires=Instant::now();}
        assert_eq!(data(request(&f,"bob",f.bob,f.alice,None).await),no_call);
        assert_eq!(request(&f,"bob",f.bob,f.alice,Some(accept(&id))).await.status(),StatusCode::CONFLICT);
        let ringing=data(request(&f,"alice",f.alice,f.bob,Some(invite())).await);let id=ringing["call"]["id"].as_str().unwrap().to_owned();
        data(request(&f,"bob",f.bob,f.alice,Some(accept(&id))).await);
        {let mut registry=f.registry.lock().await;registry.values_mut().next().unwrap().callee_seen=Instant::now()-Duration::from_secs(HEARTBEAT_SECS);}
        assert_eq!(data(request(&f,"alice",f.alice,f.bob,None).await),no_call);
        let ringing=data(request(&f,"alice",f.alice,f.bob,Some(invite())).await);let id=ringing["call"]["id"].as_str().unwrap().to_owned();
        data(request(&f,"bob",f.bob,f.alice,Some(accept(&id))).await);
        f.db.delete_session("call-fixture-bob").await.unwrap();
        assert_eq!(data(request(&f,"alice",f.alice,f.bob,None).await),no_call);
        assert!(f.registry.lock().await.is_empty());
        // Ordinary account relocation revokes the old session. Returning to
        // the same organization with a new session never resurrects the call.
        let ringing=data(request(&f,"alice",f.alice,f.bob,Some(invite())).await);let id=ringing["call"]["id"].as_str().unwrap().to_owned();
        data(request(&f,"bob-second",f.bob,f.alice,Some(accept(&id))).await);
        assert!(f.db.admin_update_user(f.bob,None,None,None,Some(Some(f.outside)),None).await.unwrap());
        assert_eq!(request(&f,"alice",f.alice,f.bob,None).await.status(),StatusCode::FORBIDDEN);
        assert!(f.db.admin_update_user(f.bob,None,None,None,Some(Some(f.org)),None).await.unwrap());
        f.db.create_session("call-fixture-bob-return",f.bob,now_secs()+3600).await.unwrap();
        assert_eq!(data(request(&f,"alice",f.alice,f.bob,None).await),no_call);
        assert_eq!(data(request(&f,"bob-return",f.bob,f.alice,None).await),no_call);
        assert!(f.registry.lock().await.is_empty());
    }

    #[test]
    fn ordinary_voice_envelopes_and_bounded_mailboxes() {
        assert!(valid_sdp(audio()));assert!(valid_signal(Kind::Candidate,&ice()));
        assert!(!valid_sdp(&audio().replace("m=audio","m=video")));
        assert!(!valid_sdp(&audio().replace("a=sendrecv","a=recvonly")));
        assert!(!valid_sdp(&audio().replace("sha-256","sha-1")));
        assert!(!valid_sdp("v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n"));
        assert!(!host_udp_candidate("candidate:fixture 1 tcp 1 fixture.local 9 typ host"));
        assert!(!host_udp_candidate("candidate:fixture 1 udp 1 fixture.local 9 typ relay"));
        assert!(!valid_sdp(&"x".repeat(MAX_SDP+1)));
        let mut mailbox=Mailbox::default();
        for _ in 0..MAX_EVENTS{assert!(mailbox.push(Kind::Candidate,ice()));}
        assert!(!mailbox.push(Kind::Candidate,ice()));
        let (events,cursor)=mailbox.poll(0).unwrap();assert_eq!(events.len(),MAX_EVENTS);
        assert!(mailbox.poll(cursor).unwrap().0.is_empty());assert!(!mailbox.push(Kind::Candidate,ice()));
        assert!(mailbox.poll(cursor-1).is_none());
        let mut mailbox=Mailbox::default();assert!(mailbox.push(Kind::Offer,"x".repeat(MAX_SIGNAL_BYTES)));assert!(!mailbox.push(Kind::Candidate,ice()));
    }
}
