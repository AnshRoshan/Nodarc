// Optional disconnected-network diagnostic. No real API/account, media, public
// STUN/TURN, forced ICE configuration, disk save, or network addresses logged.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { observePeerStates } from "./direct-peer-observation.mjs";

const here = fileURLToPath(new URL(".", import.meta.url));
const req = createRequire(join(process.env.CORTEX_PEER_DEPS ?? "", "package.json"));
const { build } = req("esbuild");
const { chromium } = req("playwright");
const namespace = execFileSync("readlink", ["/proc/self/ns/net"], {encoding:"utf8"}).trim();
assert.ok(process.env.CORTEX_PEER_ISOLATED_NS && namespace === process.env.CORTEX_PEER_ISOLATED_NS,
  "Unsupported: run only inside the prepared isolated network namespace");
for (const args of [["route","show","default"],["-6","route","show","default"]])
  assert.equal(execFileSync("ip", args, {encoding:"utf8"}).trim(), "", "Refuse network namespace with default route");

const output = await build({entryPoints:[join(here,"direct-peer-browser-fixture.mjs")], bundle:true,
  write:false, platform:"browser", target:"es2022", logLevel:"silent"});
const source = output.outputFiles[0].text;
const server = createServer((req, res) => {
  if (req.url === "/fixture.js") {
    res.writeHead(200, {"content-type":"text/javascript", "cache-control":"no-store"}); res.end(source);
  } else if (req.url === "/") {
    res.writeHead(200, {"content-type":"text/html", "cache-control":"no-store"});
    res.end('<!doctype html><meta charset="utf-8"><title>Local peer fixture</title><script defer src="/fixture.js"></script>');
  } else {res.writeHead(404); res.end();}
});
await new Promise(resolve => server.listen(0,"127.0.0.1",resolve));
const origin = "http://127.0.0.1:" + server.address().port;
const empty = {transfer:null}, ok = {ok:true}, id = "a".repeat(64);
let offer, events, counts, generation = 0;
function resetMailbox() { offer = undefined; events = [[], []]; counts = {invite:0,accept:0,signal:0,offer:0,answer:0,decline:0,leave:0,host:0}; }
resetMailbox();
function box(actor, cursor = 0, signals = false) {
  if (!offer) return empty;
  const pending = signals ? events[actor - 1].slice(cursor) : [];
  return {transfer:{...offer,role:actor === 1 ? "sender" : "receiver",
    events:pending,next_cursor:cursor + pending.length}};
}
function mailbox(actor, visit, path, method, headers, body) {
  assert.equal(visit,generation);
  assert.equal(path, "/api/dm-transfer?with=" + (actor === 1 ? 2 : 1) + "&org=7");
  if (method === "GET") {
    assert.deepEqual(headers, {"X-Cortex-Transfer-Viewer":String(actor)});
    assert.equal(body,null); return box(actor);
  }
  assert.equal(method,"POST");
  assert.deepEqual(headers, {"X-Cortex-Transfer-Viewer":String(actor),"X-Cortex-Transfer-Action":"1"});
  if (body.action === "invite") {
    assert.equal(actor,1); assert.equal(body.consent,"direct-ip-v1"); assert.equal(offer,undefined);
    assert.equal(body.name,"fixture.bin"); assert.equal(body.size,512 * 1024); assert.match(body.sha256,/^[a-f0-9]{64}$/);
    offer={id,name:body.name,size:body.size,sha256:body.sha256,state:"offered",expires_at:Math.floor(Date.now()/1000)+60};
    counts.invite++; return box(actor);
  }
  assert.ok(offer); assert.equal(body.id,id);
  if(body.action==="accept") {
    assert.equal(actor,2); assert.equal(body.consent,"direct-ip-v1"); assert.equal(offer.state,"offered");
    offer.state="accepted"; offer.expires_at=Math.floor(Date.now()/1000)+300; counts.accept++; return box(actor);
  }
  if(body.action==="poll") {
    assert.ok(Number.isSafeInteger(body.cursor) && body.cursor>=0 && body.cursor<=events[actor-1].length);
    return box(actor,body.cursor,true);
  }
  if(body.action==="signal") {
    assert.equal(offer.state,"accepted"); assert.ok(counts.accept===1);
    if (body.kind==="offer" || body.kind==="answer") {
      assert.equal(body.kind, actor===1?"offer":"answer");
      const media=body.payload.split(/\r?\n/).filter(line=>line.startsWith("m="));
      assert.equal(media.length,1); assert.ok(media[0].startsWith("m=application "));
      if (body.kind==="answer") assert.equal(counts.offer,1);
      assert.equal(counts[body.kind],0); counts[body.kind]++;
    } else {
      assert.equal(body.kind,"candidate");
      // Keep only the type/counter; never print the candidate or SDP.
      const candidate=JSON.parse(body.payload).candidate;
      const words=candidate.split(/ +/); const typ=words.indexOf("typ");
      assert.ok(typ>0 && words[typ+1]==="host" && words.lastIndexOf("typ")===typ);
      assert.equal(counts[actor===1?"offer":"answer"],1);
      counts.host++;
    }
    const inbox=events[actor===1?1:0];
    inbox.push({seq:inbox.length+1,kind:body.kind,payload:body.payload}); counts.signal++;
    return ok;
  }
  if(body.action==="decline" || body.action==="leave") {
    counts[body.action]++; offer=undefined; return empty;
  }
  throw new Error("Unexpected synthetic route action");
}

const browsers=[], pages=[];
let stage="setup";
const diagnostics=()=>Promise.all(pages.map(p=>p.evaluate(()=>window.peerDiagnostic())));
const until=(predicate, timeoutMs)=>observePeerStates(diagnostics,predicate,{timeoutMs});
const invoke=(index, name, arg)=>pages[index].evaluate(({name,arg})=>window.peerFixture[name](arg),{name,arg});
async function fresh() {
  await Promise.all(pages.map(p=>p.evaluate(()=>window.peerFixture.loseScope())));
  generation++; resetMailbox();
  await Promise.all([invoke(0,"reset",{actor:1,generation}),invoke(1,"reset",{actor:2,generation})]);
}
async function offerFixture() {
  await invoke(0,"invite","direct-ip-v1");
  // refresh() can return immediately while a periodic status read is already
  // in flight. Observe the real polling result rather than treating that
  // transient stale snapshot as an unavailable peer connection.
  const d=await until(a=>a[0].state==="waiting"&&a[1].state==="incoming");
  assert.equal(d[0].state,"waiting"); assert.equal(d[1].state,"incoming");
  assert.equal(counts.invite,1); assert.equal(counts.accept,0);
  assert.ok(d.every(x=>x.peers===0)); assert.equal(counts.signal,0);
}
try {
  for(const actor of [1,2]) {
    // Separate Chromium processes ensure the two headless documents may both
    // be visible; never simulate document visibility or WebRTC candidate types.
    const browser=await chromium.launch({headless:true}); browsers.push(browser);
    const context=await browser.newContext({acceptDownloads:false});
    const p=await context.newPage(); pages.push(p);
    await p.route("**/*", r => r.request().url().startsWith(origin + "/") ? r.continue() : r.abort());
    await p.exposeFunction("fixtureMailbox",(visit,path,method,headers,body)=>mailbox(actor,visit,path,method,headers,body));
    await p.goto(origin+"/");
    await p.waitForFunction(()=>!!window.peerFixture);
    assert.equal(await p.evaluate(()=>isSecureContext && !document.hidden),true,"Unsupported: both loopback browser pages must be secure and visible");
  }
  // Start both controllers together. The first page must not accumulate
  // background reads while the second Chromium process is still launching.
  await Promise.all([invoke(0,"reset",{actor:1,generation}),invoke(1,"reset",{actor:2,generation})]);
  stage="unconsented offer";
  await assert.rejects(invoke(0,"invite","not-consented"),/explicit consent/);
  assert.equal(counts.invite,0);
  stage="unconsented acceptance";
  await offerFixture();
  await assert.rejects(invoke(1,"accept","not-consented"),/explicit consent/);
  assert.equal(counts.accept,0); assert.equal(counts.signal,0);
  assert.ok((await diagnostics()).every(x=>x.peers===0));
  console.log("PASS: recipient cannot start a peer without explicit consent");
  stage="decline";
  await invoke(1,"decline");
  assert.equal(counts.decline,1); assert.equal(counts.accept,0); assert.equal(counts.signal,0);
  assert.ok((await diagnostics()).every(x=>x.peers===0));
  console.log("PASS: explicit offer/decline before any peer creation");
  stage="scope loss";
  await fresh(); await offerFixture(); await invoke(1,"loseScope");
  await assert.rejects(invoke(1,"accept","direct-ip-v1"));
  assert.equal(counts.accept,0); assert.ok((await diagnostics()).every(x=>x.peers===0));
  console.log("PASS: stale recipient scope cannot start a peer");
  stage="offer observation";
  await fresh(); await offerFixture();
  stage="explicit acceptance";
  await invoke(1,"accept","direct-ip-v1");
  assert.equal(counts.accept,1);
  stage="real peer transport";
  const d=await until(a=>a[0].state==="sent"&&a[1].state==="received",90000);
  if(d[0].state!=="sent"||d[1].state!=="received") {
    console.error("NO VERIFIED DIRECT CONNECTION: real peer fixture did not confirm delivery.", JSON.stringify(d));
    throw Error("Host-only ICE or transport unavailable; do not count this as a pass");
  }
  assert.equal(counts.accept,1); assert.ok(counts.host>0); assert.ok(d.every(x=>x.peers===1&&x.progress&&x.allClosed&&!x.receiptExposed));
  for(const x of d) assert.deepEqual(x.selected,["host","host"],"Host/host selected candidate pair was not verified");
  assert.deepEqual(await invoke(1,"saveFixture"),{name:"fixture.bin",type:"application/octet-stream",size:512*1024,exact:true,verified:true,consumed:true});
  assert.equal(await invoke(1,"saveFixture"),null);
  console.log("PASS: real two-browser host-only data channel, exact verified bytes and one-shot explicit receipt; no disk save");
} catch {
  // Avoid raw exceptions/Playwright traces: those may include SDP, candidates,
  // fixture request payloads or network addresses.
  console.error("FAIL/UNSUPPORTED: " + stage + "; no successful peer-transfer claim.");
  // Only fixed labels and numeric counters are printed; a mailbox, SDP,
  // candidate, request error or network address must never appear here.
  console.error("Fixture action counts:", JSON.stringify(counts));
  process.exitCode=1;
} finally {
  await Promise.allSettled(pages.map(p=>p.evaluate(()=>window.peerFixture?.loseScope())));
  await Promise.allSettled(browsers.map(b=>b.close()));
  await new Promise(resolve=>server.close(resolve));
}
