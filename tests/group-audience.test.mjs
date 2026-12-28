import test from "node:test";
import assert from "node:assert/strict";
import { GroupAudienceUnavailable, parseAudience, readGroupAudience } from "../src/groupAudienceClient.ts";

const expected={groupId:7,orgId:9,actorEmail:"synthetic@example.invalid",actorRole:"user"};
const sample=(scope="group",reason="shared_group_member",effective=4,enrolled=3)=>({
  audience:{scope,effective_org_accounts:effective,explicitly_enrolled_org_accounts:enrolled,
    policy:{organization_admins_can_access:true,instance_owner_can_access:true},
    viewer:{reason,can_manage_group:false,can_manage_members:false,can_transfer_group_ownership:false,can_leave_group:true},
    unexpected_private_value:"never retained",
  }
});
function fixture({group=7,org=9,scope="group",role="user",email="synthetic@example.invalid",status=200,secondActorChanged=false}={}){
  const calls=[];let actorCalls=0;
  const send=async(path,opts)=>{
    calls.push({path,...opts});
    const response=(data,status=200)=>new Response(JSON.stringify(data),{status});
    if(path==="/api/me")return response({email:secondActorChanged&&++actorCalls===2?"changed@example.invalid":email,role});
    if(path==="/api/groups/7")return response({group:{id:group,org_id:org,scope}});
    if(path==="/api/groups/7/audience")return response(sample(scope),status);
    throw new Error("unexpected path");
  };
  return {send,calls};
}
test("scope-specific snapshots preserve counts without summing or retaining account data",()=>{
  assert.deepEqual(parseAudience(sample(),"group","user"),{
    scope:"group",effectiveOrgAccounts:4,enrolledOrgAccounts:3,
    administratorsCanAccess:true,instanceOwnerCanAccess:true,reason:"shared_group_member",
  });
  assert.equal(parseAudience(sample("personal","personal_owner",2,null),"personal","user").enrolledOrgAccounts,null);
  assert.equal(parseAudience(sample("org","organization_member",20,null),"org","user").effectiveOrgAccounts,20);
  assert.equal(parseAudience(sample("group","instance_owner",0,0),"group","root").effectiveOrgAccounts,0);
  assert.equal(parseAudience(sample("group","organization_admin"),"group","admin").reason,"organization_admin");
});
test("malformed totals, wrong scope, role/identity mismatch, unknown policies are not displayed",()=>{
  for(const malformed of [
    sample("group","shared_group_member",1,2), sample("group","shared_group_member","4",3),
    sample("group","shared_group_member",NaN,3),sample("group","shared_group_member",-1,0),
    sample("group","instance_owner"),sample("org","organization_member",20,null),
    {audience:null}, {...sample(),audience:{...sample().audience,policy:{}}},
  ]) assert.throws(()=>parseAudience(malformed,"group","user"));
  assert.throws(()=>parseAudience(sample("personal","personal_owner",3,1),"personal","user"));
});
test("fetch is read-only and exact current group/actor scoped, including second identity check",async()=>{
  const f=fixture(),signal=new AbortController().signal;
  const audience=await readGroupAudience(expected,"group",signal,f.send);
  assert.equal(audience.enrolledOrgAccounts,3);
  assert.deepEqual(f.calls.map(c=>c.path),["/api/me","/api/groups/7","/api/groups/7/audience","/api/me"]);
  assert.ok(f.calls.every(c=>c.method==="GET"&&c.credentials==="same-origin"&&c.cache==="no-store"&&c.signal===signal&&!c.body));
  for(const opts of [{group:8},{org:10},{scope:"personal"},{role:"admin"},{email:"changed@example.invalid"},{secondActorChanged:true}]) {
    const altered=fixture(opts);
    await assert.rejects(()=>readGroupAudience(expected,"group",signal,altered.send),GroupAudienceUnavailable);
  }
});
test("access loss rejects without preserving a stale summary; abort refuses late reads",async()=>{
  const signal=new AbortController().signal;
  for(const status of [401,403,404]){
    const f=fixture({status});
    await assert.rejects(()=>readGroupAudience(expected,"group",signal,f.send),e=>e instanceof GroupAudienceUnavailable&&e.groupAccessLost);
  }
  const aborted=new AbortController();aborted.abort();
  const f=fixture();
  await assert.rejects(()=>readGroupAudience(expected,"group",aborted.signal,f.send),{name:"AbortError"});
  assert.equal(f.calls.length,1);
});
