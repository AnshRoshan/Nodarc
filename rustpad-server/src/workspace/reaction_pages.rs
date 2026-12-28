//! Read-only paging of historic reaction sets. Same authorization as the
//! conversation itself; no actor identities or unscoped reaction lookups.
use super::{dm_ctx, epk_header, err, membership_actor, membership_group, polls, with_db, DmQuery};
use crate::{
    auth::{DatabaseBusy, Forbidden, SESSION_COOKIE},
    crypto,
    database::{ChatMessage, Database, ReactionScope, MAX_DISTINCT_REACTIONS},
};
use serde::Deserialize;
use serde_json::{json, Value};
use warp::{http::StatusCode, reply::Response, Filter, Rejection};

pub(super) async fn live(db: &Database, scope: ReactionScope, viewer: i64, messages: Vec<ChatMessage>) -> Result<Vec<Value>,Rejection> {
    let ids: Vec<_> = messages.iter().map(|m|m.id).collect();
    let mut pages=db.bounded_reaction_pages(scope,viewer,&ids,0).await
        .map_err(|e|warp::reject::custom(DatabaseBusy(e)))?;
    Ok(messages.into_iter().map(|message|{
        let page=pages.remove(&message.id).unwrap_or_default();
        let mut value=json!(message);
        value["reactions"]=json!(page.reactions);
        value["reaction_overflow"]=json!(page.reaction_overflow);
        value["reaction_next_offset"]=json!(page.reaction_next_offset);
        value
    }).collect())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PageRequest {
    kind: String,
    msg_id: i64,
    offset: i64,
}

async fn page(session: Option<String>, db: Database, epk: Option<String>, raw: bytes::Bytes) -> Result<Response,Rejection> {
    let _gate=crate::access_gate().read().await;
    let user=membership_actor(&db,session.clone()).await?;
    let Some(req)=crypto::open_request(&epk,&raw).and_then(|b|serde_json::from_slice::<PageRequest>(&b).ok()) else {
        return Ok(polls::no_store(err(StatusCode::BAD_REQUEST,"bad reaction page")));
    };
    if !matches!(req.kind.as_str(),"ws"|"dm") || req.msg_id<=0 ||
        !(0..=i64::MAX-MAX_DISTINCT_REACTIONS).contains(&req.offset) {
        return Ok(polls::no_store(err(StatusCode::BAD_REQUEST,"bad reaction page")));
    }
    let context=db.reaction_context(&req.kind,req.msg_id).await
        .map_err(|e|warp::reject::custom(DatabaseBusy(e)))?
        .ok_or_else(||warp::reject::custom(Forbidden))?;
    let scope=if req.kind=="ws" {
        let group=membership_group(&db,&user,context.0).await?;
        if group.org_id!=context.1 {return Err(warp::reject::custom(Forbidden));}
        ReactionScope::Group { group:group.id, org:group.org_id }
    } else {
        let peer=if user.id==context.0 { context.2 }
            else if user.id==context.2 { context.0 }
            else { return Err(warp::reject::custom(Forbidden)); };
        let org=dm_ctx(&db,&user,&DmQuery{with:peer,org:Some(context.1)}).await?;
        if org!=context.1 {return Err(warp::reject::custom(Forbidden));}
        ReactionScope::Dm { org, actor:user.id, peer }
    };
    let mut pages=db.bounded_reaction_pages(scope,user.id,&[req.msg_id],req.offset).await
        .map_err(|e|warp::reject::custom(DatabaseBusy(e)))?;
    let fresh=membership_actor(&db,session).await?;
    if (fresh.id,&fresh.role,fresh.org_id)!=(user.id,&user.role,user.org_id) {
        return Err(warp::reject::custom(Forbidden));
    }
    let page=pages.remove(&req.msg_id).unwrap_or_default();
    Ok(polls::no_store(crypto::seal_reply(&epk,&json!(page))))
}

pub(super) fn routes(db:Database)->impl Filter<Extract=(Response,),Error=Rejection>+Clone{
    warp::path!("reaction" / "page").and(warp::post())
        .and(warp::cookie::optional::<String>(SESSION_COOKIE)).and(with_db(db))
        .and(epk_header()).and(warp::body::content_length_limit(4096))
        .and(warp::body::bytes()).and_then(page)
}
