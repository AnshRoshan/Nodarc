import assert from "node:assert/strict";

const username = "fixture-invited-member";
const displayName = "Fixture Invited Member";

export function isPrivateAccountInvite(value, origin) {
  // Do not navigate if the clipboard contains a different URL or stale text.
  const prefix = origin + "/#invite=";
  return typeof value === "string" && value.startsWith(prefix) &&
    /^[0-9a-f]{64}$/.test(value.slice(prefix.length)) && value.length === prefix.length + 64;
}

async function captureInvitation(manager, origin) {
  const context=manager.context();
  await context.grantPermissions(["clipboard-read","clipboard-write"],{origin});
  await manager.bringToFront();
  const clear=()=>manager.evaluate(()=>navigator.clipboard.writeText(""));
  try {
    await clear();
    const panel=manager.getByRole("region",{name:"Account invitations",exact:true});
    await manager.getByRole("button",{name:"Account",exact:true}).click();
    await manager.getByRole("menuitem",{name:"Settings",exact:true}).click();
    await manager.getByRole("button",{name:"Org members",exact:true}).click();
    await panel.getByRole("button",{name:"Refresh pending invitations",exact:true}).click();
    await panel.getByLabel("New member's login username",{exact:true}).fill(username);
    await panel.getByRole("button",{name:"Create invitation link",exact:true}).click();
    await panel.getByText("Private link for "+username,{exact:true}).waitFor({state:"visible"});
    await panel.getByRole("button",{name:"Copy private link",exact:true}).click();
    await panel.getByText("Copied privately. Send it only to the intended person using a trusted channel.",{exact:true})
      .waitFor({state:"visible"});
    const link=await manager.evaluate(()=>navigator.clipboard.readText());
    assert.ok(isPrivateAccountInvite(link,origin),"Expected a private link for the disposable fixture origin");
    return link;
  } finally {
    try {await clear();} finally {await context.clearPermissions();}
  }
}

async function openInvitation(context,origin,link) {
  const page=await context.newPage();
  let requests=0;
  page.on("request",request=>{
    if(request.method()==="POST" && request.url()===origin+"/api/accept-invitation")requests++;
  });
  await page.goto(link,{waitUntil:"domcontentloaded"});
  await page.getByRole("heading",{name:"You've received an invitation",exact:true}).waitFor({state:"visible"});
  assert.ok(page.url()===origin+"/","Invitation address was not scrubbed");
  assert.equal(requests,0,"Opening an invitation must not send an invitation POST");
  return {page, requests:()=>requests};
}

export async function verifyNewAccountInvitation({
  browser,manager,origin,orgId,orgName,groupPath,newBrowserContext,api,ok,deny,eventually,password,
}) {
  const managerContext=manager.context();
  const link=await captureInvitation(manager,origin);
  const invitedRow=async()=>{
    const result=await ok(managerContext,origin,"GET","/api/admin/users");
    return result.users.find(user=>user.email===username);
  };
  assert.ok(!await invitedRow(),"Issuing a link must not create an account");

  const recipient=await newBrowserContext(browser,origin,390);
  try {
    const {page,requests}=await openInvitation(recipient.context,origin,link);
    await deny(recipient.context,origin,"/api/me");
    await page.getByRole("button",{name:"Preview invitation",exact:true}).click();
    await page.getByRole("heading",{name:"Set up your invited account",exact:true}).waitFor({state:"visible"});
    await page.getByText(username,{exact:true}).waitFor({state:"visible"});
    await page.getByText(orgName,{exact:true}).waitFor({state:"visible"});
    assert.equal(requests(),1,"Only the explicitly requested preview may be sent");
    assert.ok(!await invitedRow(),"Previewing an invitation must not create an account");
    await deny(recipient.context,origin,"/api/me");

    const secret=password();
    await page.getByLabel(/^Display name\s*\*?$/).fill(displayName);
    await page.getByLabel(/^Choose a password\s*\*?$/).fill(secret);
    await page.getByLabel(/^Confirm password\s*\*?$/).fill(secret);
    await page.getByRole("button",{name:"Create invited account",exact:true}).click();
    await page.getByRole("heading",{name:"Your account is ready",exact:true}).waitFor({state:"visible"});
    assert.equal(requests(),2,"Expected exactly one preview and one explicit redemption");
    const admitted=await invitedRow();
    assert.ok(admitted?.role==="user" && admitted.org_id===orgId &&
      admitted.name===displayName,"Expected a new ordinary member of the intended organization");
    await deny(recipient.context,origin,"/api/me");
    await page.getByRole("button",{name:"Continue to sign in",exact:true}).click();
    await deny(recipient.context,origin,"/api/me");
    await page.getByPlaceholder("your username").fill(username);
    await page.locator('input[type=password]').fill(secret);
    await page.getByRole("button",{name:"Continue",exact:true}).click();
    await eventually(async()=>{
      const res=await api(recipient.context,origin,"GET","/api/me");
      if(!res.ok())return false;
      const me=await res.json();
      return me.email===username && me.role==="user";
    });
    await deny(recipient.context,origin,groupPath);
    await deny(recipient.context,origin,"/api/admin/users");
    assert.equal(recipient.externalRequests(),0,"Unexpected external invitation page traffic");
  } finally {await recipient.context.close();}

  const replay=await newBrowserContext(browser,origin,390);
  try {
    const {page,requests}=await openInvitation(replay.context,origin,link);
    await page.getByRole("button",{name:"Preview invitation",exact:true}).click();
    await page.getByRole("heading",{name:"Invitation unavailable",exact:true}).waitFor({state:"visible"});
    assert.equal(requests(),1,"A used link may only attempt preview");
    assert.equal(await page.getByRole("button",{name:"Create invited account",exact:true}).count(),0);
    await deny(replay.context,origin,"/api/me");
    assert.equal(replay.externalRequests(),0,"Unexpected external used-link page traffic");
  } finally {await replay.context.close();}
}
