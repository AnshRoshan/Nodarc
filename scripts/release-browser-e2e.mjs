// Manual actual Caddy/Rust/SQLite/Chromium check. Never target a live server.
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

import { openPrivateLinksFixture, verifyRevokedPrivateLinks } from "./release-private-links-fixture.mjs";
import { verifyChatSearchContext } from "./release-chat-context-fixture.mjs";
import { verifyNewAccountInvitation } from "./release-account-invitation-fixture.mjs";

export const fullContainerId = value => /^[a-f0-9]{64}$/.test(value);
export const fullImageId = value => /^sha256:[a-f0-9]{64}$/.test(value);

// No caller-supplied target, path, account or Docker arguments. The image
// under test is a locally loaded and resolved immutable image ID.
export function localEndpoint(env, docker) {
  const endpoint=env.DOCKER_HOST && !env.DOCKER_CONTEXT
    ? env.DOCKER_HOST : docker(["context","inspect","--format","{{.Endpoints.docker.Host}}",docker(["context","show"])]);
  if(!/^unix:\/\/\/[^\r\n]+$/.test(endpoint))throw new Error("Select a local Unix Docker endpoint");
  return endpoint;
}
export function disposableContainerArgs(image) {
  if(!fullImageId(image))throw new Error("Invalid reviewed image ID");
  return ["create","--pull=never","--network","none",
    "-e","ADMIN_PASSWORD","-e","ADMIN_USERNAME=cortex-release-fixture",
    "-e","DOMAIN=http://127.0.0.1:8080",image];
}
export function relayArgs(container) {
  if(!fullContainerId(container))throw new Error("Invalid disposable container ID");
  return ["exec","-i",container,"nc","127.0.0.1","8080"];
}
export function cleanupArgs(container) {
  if(!fullContainerId(container))throw new Error("Invalid disposable container ID");
  return ["rm","-f","-v",container];
}
export function sameLocalOrigin(value,origin) {
  try {
    const url=new URL(value), expected=new URL(origin);
    return url.origin===expected.origin ||
      (url.protocol==="ws:" && expected.protocol==="http:" && url.host===expected.host);
  } catch { return false; }
}

const rootUsername="cortex-release-fixture";
const adminUsername="fixture-admin";
const memberUsername="fixture-member";
const groupName="Release fixture private group";
const message="Cortex release fixture roundtrip alpha";
const reply="Cortex release fixture roundtrip reply";
const password=()=>randomBytes(24).toString("hex");
const deadline=30_000;

async function eventually(check) {
  const until=Date.now()+deadline;
  do {
    if(await check())return;
    await delay(300);
  } while(Date.now()<until);
  throw new Error("Expected condition did not become true");
}
function requireStatus(response, wanted) {
  assert.ok(wanted.includes(response.status()), "Unexpected local response status");
}
async function api(context,origin,method,path,data,headers) {
  if(!path.startsWith("/api/") || path.startsWith("//"))throw new Error("Fixture API path refused");
  const url=new URL(path,origin);
  assert.equal(url.origin,origin);
  const response=await context.request.fetch(url.href,{method,data,headers,maxRedirects:0,timeout:10_000});
  return response;
}
async function ok(context,origin,method,path,data,headers) {
  const res=await api(context,origin,method,path,data,headers);
  requireStatus(res,[200,201,204]);
  return res.status()===204?null:res.json();
}
async function deny(context,origin,path) {
  requireStatus(await api(context,origin,"GET",path),[401,403,404]);
}

async function newBrowserContext(browser,origin,width=1280) {
  const context=await browser.newContext({viewport:{width,height:900},serviceWorkers:"block",acceptDownloads:false});
  // No fake responses: allow real loopback requests only, fail closed for
  // remote URLs (including a potential regression adding an external asset).
  let blocked=0;
  await context.route("**/*",route=>{
    if(sameLocalOrigin(route.request().url(),origin))return route.continue();
    blocked++;return route.abort();
  });
  await context.routeWebSocket("**/*",socket=>{
    if(sameLocalOrigin(socket.url(),origin))socket.connectToServer();
    else {blocked++;socket.close();}
  });
  return {context,externalRequests:()=>blocked};
}
async function login(context,origin,username,secret) {
  const page=await context.newPage();
  page.setDefaultTimeout(deadline);
  await page.goto(origin+"/",{waitUntil:"domcontentloaded"});
  await deny(context,origin,"/api/me");
  await page.getByRole("button",{name:"Sign in",exact:true}).first().click();
  await page.getByPlaceholder("your username").fill(username);
  await page.locator('input[type=password]').fill(secret);
  await page.getByRole("button",{name:"Continue",exact:true}).click();
  await eventually(async()=>{
    const res=await api(context,origin,"GET","/api/me");
    if(!res.ok())return false;
    return (await res.json()).email===username;
  });
  return page;
}
async function groupChat(page) {
  const chat=page.getByRole("button",{name:"Chat",exact:true});
  if (await chat.getAttribute("aria-current") !== "page") await chat.click();
  await page.getByRole("button",{name:"Switch space",exact:true}).click();
  await page.getByRole("button",{name:new RegExp(groupName)}).filter({hasNotText:"actions"}).first().click();
  await page.getByPlaceholder("Message the group…").waitFor({state:"visible"});
}
async function sendChat(page,body,replying=false) {
  await page.getByPlaceholder("Message the group…").fill(body);
  await page.getByRole("button",{name:replying?"Send reply":"Send message",exact:true}).click();
}
async function row(page,text) {
  const item=page.locator("[data-chat-row]").filter({hasText:text}).first();
  await item.waitFor({state:"visible"});
  return item;
}
async function viewport(page,width) {
  await page.setViewportSize({width,height:800});
  await eventually(async()=>page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth+2));
}
async function runFixture(browser,origin,secret,stage) {
  stage("signed-out root and disposable organization");
  const bootstrap=await newBrowserContext(browser,origin);
  const adminSecret=password(), memberSecret=password();
  let orgId;
  try {
    const root=bootstrap.context;
    await login(root,origin,rootUsername,secret);
    const result=await ok(root,origin,"POST","/api/admin/orgs",{name:"Release fixture organization",slug:"release-fixture"});
    orgId=result.org.id;
    assert.ok(Number.isSafeInteger(orgId)&&orgId>0);
    for(const [email,name,role,pw] of [[adminUsername,"Fixture Admin","admin",adminSecret],[memberUsername,"Fixture Member","user",memberSecret]]) {
      await ok(root,origin,"POST","/api/admin/users",{email,name,role,password:pw,org_id:orgId});
    }
    assert.equal(bootstrap.externalRequests(),0,"Unexpected external page traffic");
  } finally {await bootstrap.context.close();}

  stage("independent human sessions and private group");
  const a=await newBrowserContext(browser,origin), b=await newBrowserContext(browser,origin);
  try {
    const manager=await login(a.context,origin,adminUsername,adminSecret);
    const member=await login(b.context,origin,memberUsername,memberSecret);
    const org=await ok(a.context,origin,"GET","/api/org");
    assert.equal(org.org.id,orgId);
    const memberId=org.members.find(user=>user.email===memberUsername)?.id;
    assert.ok(Number.isSafeInteger(memberId)&&memberId>0);
    const created=await ok(a.context,origin,"POST","/api/groups",{name:groupName,scope:"group"});
    const groupId=created.group.id;
    assert.ok(Number.isSafeInteger(groupId)&&groupId>0);
    await ok(a.context,origin,"POST",`/api/groups/${groupId}/workspaces`,{name:"Release fixture workspace"});
    const groupPath=`/api/groups/${groupId}`;
    await deny(b.context,origin,groupPath);

    stage("new ordinary account invitation, separate sign-in and single use");
    await verifyNewAccountInvitation({
      browser,manager,origin,orgId,orgName:org.org.name,groupPath,newBrowserContext,api,ok,deny,eventually,password,
    });

    const marker={"X-Cortex-Membership-Action":"1"};
    await ok(a.context,origin,"POST","/api/group-invitations",{action:"issue",group_id:groupId,recipient_id:memberId},marker);
    await deny(b.context,origin,groupPath);
    stage("recipient preview is not membership; explicit accept");
    await member.reload({waitUntil:"domcontentloaded"});
    await viewport(member,390);
    await member.getByRole("button",{name:"Group invitations",exact:true}).click();
    const dialog=member.getByRole("dialog");
    await dialog.getByRole("button",{name:"Refresh invitations",exact:true}).click();
    await dialog.getByText(groupName,{exact:true}).waitFor({state:"visible"});
    await deny(b.context,origin,groupPath);
    await dialog.getByRole("button",{name:"Accept",exact:true}).click();
    await deny(b.context,origin,groupPath);
    await dialog.getByRole("button",{name:"Confirm accept",exact:true}).click();
    await eventually(async()=>(await api(b.context,origin,"GET",groupPath)).status()===200);
    await dialog.getByText("No pending invitations.",{exact:true}).waitFor({state:"visible"});
    await dialog.getByRole("button",{name:"Done",exact:true}).click();

    stage("real encrypted group chat, reply and scoped search");
    await viewport(member,1280);
    await manager.reload({waitUntil:"domcontentloaded"});
    await member.reload({waitUntil:"domcontentloaded"});
    await groupChat(manager);await groupChat(member);
    await sendChat(manager,message);
    const m=await row(member,message);
    const messageId=await m.getAttribute("data-chat-row");
    assert.match(messageId??"",/^\d+$/);
    await m.hover();
    await m.getByRole("button",{name:`Message actions for message ${messageId}`,exact:true}).click();
    await member.getByRole("menuitem",{name:`Reply to message ${messageId}`,exact:true}).click();
    await sendChat(member,reply,true);
    await row(manager,reply);
    // The native parent jump is a sibling of the message row.
    await manager.getByRole("button",{name:`Reply to message #${messageId}`,exact:true}).waitFor({state:"visible"});
    stage("keyboard search context stays out of the live timeline");
    const replyId=Number(await (await row(member,reply)).getAttribute("data-chat-row"));
    assert.ok(Number.isSafeInteger(replyId)&&replyId>Number(messageId)&&replyId<Number.MAX_SAFE_INTEGER);
    await verifyChatSearchContext({page:member,origin,groupId,original:message,reply,replyId});

    stage("stable private document and board links after rename");
    const resourceLinks=await openPrivateLinksFixture({
      browser,manager:a.context,recipient:b.context,origin,groupId,groupName,ok,viewport,newBrowserContext,
    });

    stage("pin reference and live membership denial");
    await manager.getByRole("button",{name:"Pinned messages",exact:true}).click();
    await manager.getByText("No pinned messages yet.",{exact:true}).waitFor({state:"visible"});
    const original=await row(manager,message);await original.hover();
    await original.getByRole("button",{name:/^Message actions for message \d+$/}).click();
    await manager.getByRole("menuitem",{name:/^Pin message \d+$/}).click();
    await manager.getByRole("button",{name:"Pin message",exact:true}).click();
    await manager.getByText("Pinned messages · 1/20",{exact:true}).waitFor({state:"visible"});
    await ok(a.context,origin,"DELETE",`${groupPath}/members/${memberId}`);
    await deny(b.context,origin,groupPath);
    await member.locator("[data-chat-row]").filter({hasText:message}).waitFor({state:"hidden"});
    stage("revoked document and board links remain unavailable");
    await verifyRevokedPrivateLinks({
      browser,manager:a.context,recipient:b.context,origin,fixture:resourceLinks,api,deny,eventually,newBrowserContext,
    });
    assert.equal(a.externalRequests()+b.externalRequests(),0,"Unexpected external page traffic");
    await viewport(member,320);
  } finally {await Promise.all([a.context.close(),b.context.close()]);}
}

async function main() {
  assert.equal(process.argv.length,2,"This fixture accepts no target arguments");
  let phase="local Docker preflight",container,client,browser,server;
  const sockets=new Set(), relays=new Set();
  let cleanupDone=false;
  const stage=name=>{phase=name;console.log("Checking: "+name);};
  const invoke=(args,env=process.env)=>{
    const answer=spawnSync("docker",args,{env,encoding:"utf8",stdio:["ignore","pipe","pipe"],timeout:45_000});
    if(answer.status!==0)throw new Error("Local Docker command failed");
    return answer.stdout.trim();
  };
  function cleanup() {
    if(cleanupDone)return;cleanupDone=true;
    for(const socket of sockets)socket.destroy();
    for(const relay of relays)relay.kill();
    server?.close();
    if(container){try {client(cleanupArgs(container));container=undefined;}catch{console.error("Cleanup failed for exact disposable container ID: "+container);process.exitCode=1;}}
  }
  const onSignal=()=>{cleanup();process.exit(1);};
  process.once("SIGINT",onSignal);process.once("SIGTERM",onSignal);process.once("SIGHUP",onSignal);
  try {
    const endpoint=localEndpoint(process.env,invoke);
    const env={...process.env};delete env.DOCKER_HOST;delete env.DOCKER_CONTEXT;
    client=(args,extra={})=>invoke(["--host",endpoint,...args],{...env,...extra});
    const image=client(["image","inspect","--format","{{.Id}}","nodarc:local"]);
    assert.ok(fullImageId(image));
    if(!process.env.CORTEX_E2E_DEPS)throw new Error("Set the disposable browser dependency directory");
    const require=createRequire(resolve(process.env.CORTEX_E2E_DEPS,"package.json"));
    const {chromium}=require("playwright");
    const secret=password();
    const created=client(disposableContainerArgs(image),{ADMIN_PASSWORD:secret});
    assert.ok(fullContainerId(created),"Unexpected container ID");container=created;
    client(["start",container]);
    // Caddy's own loopback is the only container network. A TCP connection
    // per browser socket through Docker exec carries real, unmodified bytes.
    // No host mapping, network namespace changes, container mounts or image pulls.
    stage("container boot and private loopback bridge");
    await eventually(async()=>{
      try {client(["exec",container,"/bin/sh","-ec",'test -s /data/authpad.db; command -v nc >/dev/null; wget -q -T 2 -O /dev/null http://127.0.0.1:8080/']);return true;}
      catch {return false;}
    });
    server=createServer(socket=>{
      if(socket.remoteAddress!=="127.0.0.1"||sockets.size>=64){socket.destroy();return;}
      sockets.add(socket);socket.on("error",()=>{});
      const relay=spawn("docker",["--host",endpoint,...relayArgs(container)],{env,stdio:["pipe","pipe","ignore"]});
      relays.add(relay);relay.stdin.on("error",()=>{});relay.stdout.on("error",()=>socket.destroy());
      socket.pipe(relay.stdin);relay.stdout.pipe(socket);
      relay.on("error",()=>socket.destroy());relay.on("close",()=>{relays.delete(relay);socket.destroy();});
      socket.on("close",()=>{sockets.delete(socket);relay.kill();});
    });
    await new Promise((resolve,reject)=>{server.once("error",reject);server.listen(0,"127.0.0.1",resolve);});
    const origin="http://127.0.0.1:"+server.address().port;
    browser=await chromium.launch({headless:true});
    await runFixture(browser,origin,secret,stage);
  } catch {
    // Never print Playwright call logs (which may include credential fills),
    // response contents, cookies, container environment or browser traces.
    console.error("Release browser fixture failed at: "+phase);
    process.exitCode=1;
  } finally {
    try {await browser?.close();}catch{process.exitCode=1;}
    cleanup();
    for(const signal of ["SIGINT","SIGTERM","SIGHUP"])process.removeListener(signal,onSignal);
  }
  if(!process.exitCode)console.log("Passed: actual disposable Nodarc HTTP/browser login, new-account and group invitation acceptance, group chat/search/context/reply/pin, membership denial and compact viewport checks. No real accounts, data, external provider or production deployment.");
}
if(process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url)await main();
