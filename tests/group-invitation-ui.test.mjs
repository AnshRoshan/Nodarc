import test from "node:test";
import assert from "node:assert/strict";
import { GroupInvitationVisit, requestGroupInvite, resolvedInvitationInbox, sameInvitationInbox } from "../src/groupInviteRequests.ts";

const now=Math.floor(Date.now()/1000), id="a".repeat(64), next="b".repeat(64);
const target={id:12,name:"Guest",email:"guest@example.test"};
const managerScope={kind:"manager",groupId:5,orgId:3,actorEmail:"owner@example.test",actorRole:"user",actorId:6};
const inboxScope={kind:"inbox",orgId:3,actorEmail:target.email,actorRole:"user",actorId:12};
const proof={kind:"manager",groupName:"Private group",ownerId:6,people:[target],eligible:[target]};
const out={id,created_at:now,expires_at:now+3600,recipient:target.id};
const inc={id,created_at:now,expires_at:now+3600,group_name:"Private group"};

function fixture(t, scope=managerScope, rows=[]) {
 let context=scope.kind==="manager"?proof:{kind:"inbox"}, live=true, pending=rows.slice(), handler;
 const calls=[],views=[],accepted=[];
 const c=new GroupInvitationVisit(scope, async signal=>{
   assert.ok(!signal.aborted); if (!context) throw Error("invalid scope"); return context;
 }, async (action, signal)=>{
   assert.ok(!signal.aborted);calls.push(action);
   if(handler){const current=handler;handler=undefined;return current(action,signal)}
   if(action.action==="inbox"||action.action==="outbox")return {invitations:pending};
   if(action.action==="issue"){pending=[{...out,id:next}];return{id:next}}
   pending=pending.filter(r=>r.id!==action.id);return {ok:true};
 },()=>live,v=>views.push(v),()=>accepted.push(true));
 t.after(()=>c.dispose());
 return{c,calls,views,accepted,context:v=>{context=v},pending:v=>{pending=v},next:v=>{handler=v},leave:()=>{live=false;c.dispose()}};
}

test("manager reviews and explicitly confirms group-name disclosure, current eligible target, and exact group scope",async t=>{
 const f=fixture(t);
 await f.c.issue(target,proof.groupName,"confirm-group-label-disclosure");
 assert.deepEqual(f.calls,[]);
 await f.c.refresh();
 await f.c.issue(target,proof.groupName,"automatic");
 await f.c.issue({...target,id:99},proof.groupName,"confirm-group-label-disclosure");
 await f.c.issue(target,"Other group","confirm-group-label-disclosure");
 assert.equal(f.calls.length,1);
 await f.c.issue(target,proof.groupName,"confirm-group-label-disclosure");
 assert.deepEqual(f.calls.filter(a=>a.action==="issue"),[{action:"issue",group_id:5,recipient_id:12}]);
 assert.equal(f.c.current.rows[0].id,next);
 assert.equal(f.accepted.length,0);
 await f.c.issue(target,proof.groupName,"confirm-group-label-disclosure");
 assert.equal(f.calls.filter(a=>a.action==="issue").length,1);
});

test("manager scope, group rename or ownership/recipient change between review and confirmation blocks issue",async t=>{
 for(const changed of [{...proof,groupName:"Renamed"},{...proof,ownerId:22},{...proof,eligible:[]},{...proof,eligible:[{...target,email:"renamed"}]},null]){
  const f=fixture(t);await f.c.refresh();f.context(changed);
  await f.c.issue(target,proof.groupName,"confirm-group-label-disclosure");
  assert.equal(f.calls.filter(a=>a.action==="issue").length,0);
  assert.match(f.c.current.message, /No invitation change was sent/);
  assert.equal(f.c.current.phase,"error");
 }
});

test("only matching reviewed recipient offer may be explicitly accepted; decline never joins",async t=>{
 const f=fixture(t,inboxScope,[inc]);await f.c.refresh();
 assert.equal(f.accepted.length,0);
 for(const decision of ["revoke","unsupported"]){await f.c.decide(inc,decision,"confirm-invitation-decision")}
 await f.c.decide({...inc,group_name:"Unreviewed"},"accept","confirm-invitation-decision");
 await f.c.decide(inc,"accept","automatic");
 assert.equal(f.calls.length,1);
 await f.c.decide(inc,"accept","confirm-invitation-decision");
 assert.deepEqual(f.calls.filter(a=>a.action==="accept"),[{action:"accept",id}]);
 assert.equal(f.accepted.length,1);assert.deepEqual(f.c.current.rows,[]);
 await f.c.decide(inc,"accept","confirm-invitation-decision");
 assert.equal(f.accepted.length,1);
 const d=fixture(t,inboxScope,[inc]);await d.c.refresh();
 await d.c.decide(inc,"decline","confirm-invitation-decision");
 assert.equal(d.accepted.length,0);assert.deepEqual(d.c.current.rows,[]);
});

test("pending offer disappearance or label change before accept requires review again; manager revocation is scoped",async t=>{
 for(const rows of [[],[{...inc,group_name:"Renamed"}]]){
  const f=fixture(t,inboxScope,[inc]);await f.c.refresh();f.pending(rows);
  await f.c.decide(inc,"accept","confirm-invitation-decision");
  assert.equal(f.calls.filter(a=>a.action==="accept").length,0);assert.deepEqual(f.accepted,[]);
  assert.match(f.c.current.message, /No invitation change was sent/);
 }
 const m=fixture(t,managerScope,[out]);await m.c.refresh();
 await m.c.decide(out,"accept","confirm-invitation-decision");
 await m.c.decide(out,"revoke","confirm-invitation-decision");
 assert.deepEqual(m.calls.filter(a=>a.action==="revoke"),[{action:"revoke",group_id:5,id}]);
});

test("late result after navigation cannot publish, trigger join refresh, or dispatch extra action; duplicate clicks single-flight",async t=>{
 const f=fixture(t,inboxScope,[inc]);await f.c.refresh();
 let resolveDecision, started;
 const start=new Promise(r=>{started=r});
 f.next(()=>({invitations:[inc]}));
 // Hold the real decision after the preflight list.
 // The one-shot override is installed by the fresh list response.
 f.next(()=>{f.next(()=>new Promise(r=>{resolveDecision=r;started()}));return{invitations:[inc]}});
 const operation=f.c.decide(inc,"accept","confirm-invitation-decision");
 await start;
 await f.c.decide(inc,"accept","confirm-invitation-decision");
 const prior=f.views.length;
 f.leave();resolveDecision({ok:true});await operation;
 assert.equal(f.views.length,prior);assert.equal(f.accepted.length,0);
 assert.equal(f.calls.filter(a=>a.action==="accept").length,1);
});

test("unconfirmed mutation requires explicit refresh, no automatic retry",async t=>{
 const f=fixture(t,inboxScope,[inc]);await f.c.refresh();
 f.next(()=>{f.next(()=>{throw Error("uncertain")});return{invitations:[inc]}});
 await f.c.decide(inc,"accept","confirm-invitation-decision");
 assert.equal(f.c.current.phase,"error");
 assert.match(f.c.current.message, /change was not confirmed/);
 await f.c.decide(inc,"accept","confirm-invitation-decision");
 assert.equal(f.calls.filter(a=>a.action==="accept").length,1);
 assert.equal(f.accepted.length,0);
 await f.c.refresh();assert.equal(f.c.current.phase,"ready");
});

test("saved decision is not reported as uncertain if the subsequent access check fails", async t => {
 for (const action of ["accept", "decline", "revoke"]) {
  const manager = action === "revoke", row = manager ? out : inc;
  const f = fixture(t, manager ? managerScope : inboxScope, [row]);
  await f.c.refresh();
  f.next(() => {
   f.next(() => { f.context(null); return {ok: true}; });
   return {invitations: [row]};
  });
  await f.c.decide(row, action, "confirm-invitation-decision");
  const view = f.c.current;
  assert.equal(view.phase, "error");
  assert.match(view.message, action === "accept" ? /Invitation accepted.*Reload the workspace/ : /Invitation decision saved/);
  assert.deepEqual(view.rows, []);
  assert.equal(view.proof, undefined);
  assert.deepEqual(f.accepted, []); // no workspace refresh through a stale actor
  await f.c.decide(row, action, "confirm-invitation-decision");
  assert.equal(f.calls.filter(a => a.action === action).length, 1);
 }
});

test("wire request fixed scope marker and strict incoming/outgoing response; no extra hidden metadata accepted",async()=>{
 const signal=new AbortController().signal,calls=[];
 const fetch=(value)=>async(path,opts)=>{calls.push({path,opts});return Response.json(value)};
 assert.deepEqual(await requestGroupInvite({action:"inbox"},signal,fetch({invitations:[inc]})),{invitations:[inc]});
 assert.deepEqual(await requestGroupInvite({action:"outbox",group_id:5},signal,fetch({invitations:[out]})),{invitations:[out]});
 assert.deepEqual(await requestGroupInvite({action:"issue",group_id:5,recipient_id:12},signal,fetch({id:next})),{id:next});
 assert.deepEqual(await requestGroupInvite({action:"accept",id},signal,fetch({ok:true})),{ok:true});
 for(const {path,opts} of calls){
  assert.equal(path,"/api/group-invitations");
  assert.equal(opts.headers["X-Cortex-Membership-Action"],"1");
  assert.deepEqual([opts.credentials,opts.mode,opts.redirect,opts.cache,opts.referrerPolicy],["same-origin","same-origin","error","no-store","no-referrer"]);
 }
 for(const invitations of [[{...inc,group_id:5}],[{...inc,group_name:"x".repeat(161)}],[inc,inc],Array.from({length:21},()=>inc)]){
  await assert.rejects(requestGroupInvite({action:"inbox"},signal,fetch({invitations})));
 }
 await assert.rejects(requestGroupInvite({action:"accept",id:"wrong"},signal,()=>{assert.fail("invalid action sent")}));
 await assert.rejects(requestGroupInvite({action:"issue",group_id:5,recipient_id:0},signal,()=>{assert.fail("invalid action sent")}));
});

test("Workspace inbox entry and refresh bind actual ordinary actor and selected organization", () => {
 const data = { org: { id: 3 }, members: [{ id: 12, email: target.email, role: "user" }] };
 const actor = { email: target.email, role: "user" };
 assert.deepEqual(resolvedInvitationInbox(actor,data),inboxScope);
 assert.equal(resolvedInvitationInbox(actor,data,4),null);
 assert.equal(resolvedInvitationInbox({...actor,role:"admin"},data),null);
 assert.equal(resolvedInvitationInbox({...actor,role:"root"},data),null);
 assert.equal(resolvedInvitationInbox(actor,{...data,members:[]}),null);
 assert.equal(resolvedInvitationInbox({...actor,email:"other"},data),null);
 assert.equal(sameInvitationInbox(inboxScope,resolvedInvitationInbox(actor,data)),true);
 assert.equal(sameInvitationInbox(inboxScope,resolvedInvitationInbox(actor,{...data,members:[{...data.members[0],id:99}]})),false);
 assert.equal(sameInvitationInbox(inboxScope,resolvedInvitationInbox(actor,{...data,org:{id:4}})),false);
});
