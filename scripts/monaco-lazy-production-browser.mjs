// Actual production assets, Monaco runtime, same-origin workers and existing
// browser OT client; all account/file/chat/OT responses are synthetic.
// npm run build -- --manifest
// NODE_PATH=<test toolchain> NODARC_TEST_CHROMIUM=<chrome> node scripts/monaco-lazy-production-browser.mjs
// Repeat with --css-failure to verify the safe, explicit reload-to-retry path.
import assert from "node:assert/strict";
import { createCipheriv, createECDH, hkdfSync, randomBytes } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const require=createRequire(import.meta.url), {chromium}=require("playwright");
const root=resolve(dirname(fileURLToPath(import.meta.url)),".."), dist=resolve(root,"dist");
const read=p=>readFileSync(resolve(dist,p));
const manifest=JSON.parse(read(".vite/manifest.json"));
function closure(entries){
  const visited=new Set(),files=new Set();
  function visit(key){
    if(visited.has(key))return; visited.add(key);
    const chunk=manifest[key];assert.ok(chunk,key);
    files.add(chunk.file);
    for(const css of chunk.css??[])files.add(css);
    for(const dep of chunk.imports??[])visit(dep);
  }
  entries.forEach(visit);return files;
}
const editorEntry=manifest["src/configuredMonacoEditor.ts"];
assert.ok(editorEntry?.isDynamicEntry,"local Monaco must be a dynamic chunk");
const shell=closure(["index.html","src/mount.tsx"]);
const authenticated=closure(["src/authenticatedApp.ts"]);
const ordinary=new Set([...shell,...authenticated]);
const lazy=closure(["src/configuredMonacoEditor.ts"]);
const eagerMonaco=/\/(?:editor\.api|editor-|monaco\.contribution|configuredMonacoEditor)[^/]*\.(?:js|css)$/;
assert.ok([...lazy].some(path=>/editor\.api.*\.js$/.test(path)));
assert.ok([...lazy].some(path=>/\.css$/.test(path)));
assert.ok(![...ordinary].some(path=>eagerMonaco.test(path)), "Monaco runtime or CSS is still eager");
const editorFiles=new Set([...lazy].filter(file=>!ordinary.has(file)));
const sw=read("sw.js").toString("utf8");
for(const file of editorFiles)assert.ok(sw.includes(JSON.stringify(file)),"lazy editor asset no longer precached: "+file);
const workerPaths=[...sw.matchAll(/\{url:"([^"]*\.worker-[^"]+\.js)",revision:(?:null|"[^"]+")\}/g)].map(m=>m[1]);
assert.equal(workerPaths.length,5,"all five existing Monaco workers stay in static precache");
const measure=files=>[...files].reduce((n,path)=>{const b=read(path);return {raw:n.raw+b.length,gzip:n.gzip+gzipSync(b).length};},{raw:0,gzip:0});
const source=readFileSync(resolve(root,"rustpad-server/src/lib.rs"),"utf8");
const policy=source.match(/const CSP: &str = "([^"]+)";/);
assert.ok(policy);
const csp=policy[1].replace(/\\\n\s*/g," ");
const origin="https://monaco-fixture.example.invalid";
const failureScenario=process.argv.includes("--css-failure");
const serverKey=createECDH("prime256v1");
const pubkey=serverKey.generateKeys().toString("base64");
function derive(epk){
  return Buffer.from(hkdfSync("sha256",serverKey.computeSecret(Buffer.from(epk,"base64")),
    "cortex-salt-v1","cortex-payload-v1",32));
}
function sealed(key,value){
  const iv=randomBytes(12),cipher=createCipheriv("aes-256-gcm",key,iv);
  const ct=Buffer.concat([cipher.update(JSON.stringify(value),"utf8"),cipher.final(),cipher.getAuthTag()]);
  return {iv:iv.toString("base64"),ct:ct.toString("base64")};
}
const me={name:"Fixture User",email:"member@example.invalid",role:"user",mfa:false};
const org={id:1,name:"Synthetic Team",slug:"synthetic"};
const group={id:1,org_id:1,name:"Project team",scope:"org",created_by:1};
const workspace={id:1,group_id:1,name:"Fixture Project",slug:"alpha",created_by:1};
const docs=[
  {id:1,path:"code.ts",doc_id:"11111111111111111111111111111111",kind:"text",mime:null,size:42,text:"const fixtureValue = 42;\n"},
  {id:2,path:"notes.md",doc_id:"22222222222222222222222222222222",kind:"text",mime:null,size:26,text:"# Fixture Markdown\n"},
  {id:3,path:"large.txt",doc_id:"33333333333333333333333333333333",kind:"text",mime:null,size:700000,text:"Synthetic large-file preview."},
  {id:4,path:"fixture.png",doc_id:"44444444444444444444444444444444",kind:"binary",mime:"image/png",size:68},
].map(doc=>({...doc,workspace_id:1}));
const files=docs.map(({text,...row})=>row);
const png=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j8ioAAAAASUVORK5CYII=","base64");
const empty={last_id:0,last_sender:0,body:null,at:0,unread:0};
const mime={".html":"text/html",".js":"text/javascript",".css":"text/css",".woff2":"font/woff2",".woff":"font/woff",".ttf":"font/ttf",".svg":"image/svg+xml",".png":"image/png",".jpg":"image/jpeg",".webmanifest":"application/manifest+json",".json":"application/json",".wasm":"application/wasm"};

const browser=await chromium.launch({headless:true,...(process.env.NODARC_TEST_CHROMIUM?{executablePath:process.env.NODARC_TEST_CHROMIUM}:{})});
try{
  const context=await browser.newContext({viewport:{width:1280,height:840},serviceWorkers:"block"});
  await context.addInitScript(()=>localStorage.setItem("cortex-section",JSON.stringify("chat")));
  const page=await context.newPage();
  page.setDefaultTimeout(15000);
  const errors=[],unexpected=[],requests=new Set(),sockets=[],workerUrls=[];
  let denied=false,holdEditor=!failureScenario,editorGateSeen=false,releaseGate;
  let failCss=failureScenario,cssFailed=false,documentRequests=0;
  const waiting=new Promise(resolve=>{releaseGate=resolve});
  context.on("request",req=>{
    const url=new URL(req.url());
    if(url.origin===origin&&!url.pathname.startsWith("/api/")) requests.add(url.pathname.slice(1));
  });
  page.on("worker",worker=>workerUrls.push(worker.url()));
  page.on("pageerror",error=>errors.push(error.message));
  page.on("console",m=>{if(m.type()==="error"&&/content security policy|Refused to/i.test(m.text()))errors.push(m.text())});
  await context.routeWebSocket("**/*",socket=>{
    const url=new URL(socket.url());
    const doc=docs.find(d=>url.pathname==="/api/socket/"+d.doc_id&&d.id<=2);
    if(url.origin!==origin.replace("https:","wss:") || !doc || denied){
      unexpected.push("socket "+url.href);socket.close();return;
    }
    const visit={doc:doc.id,closed:false,handshake:false};sockets.push(visit);
    socket.onClose(()=>{visit.closed=true});
    socket.onMessage(raw=>{
      if(visit.handshake)return;
      try{
        const {epk}=JSON.parse(String(raw)), key=derive(epk);
        visit.handshake=true;
        for(const value of [{Identity:1},{History:{start:0,operations:[{id:2,operation:[doc.text]}]}}])
          socket.send(JSON.stringify(sealed(key,value)));
      }catch(error){errors.push("fixture handshake: "+error.message);socket.close()}
    });
  });
  await context.route("**/*",async route=>{
    const req=route.request(),url=new URL(req.url()),path=url.pathname,method=req.method();
    if(url.origin!==origin){unexpected.push("outside "+req.url());return route.abort()}
    if(path.startsWith("/api/")){
      const response=(data,status=200)=>route.fulfill({status,contentType:"application/json",
        body:JSON.stringify(req.headers()["x-cortex-epk"]&&status===200?sealed(derive(req.headers()["x-cortex-epk"]),data):data)});
      if(path==="/api/me"&&method==="GET")return response(me);
      if(path==="/api/org"&&method==="GET")return response({org,groups:[group],workspaces:[workspace],members:[{id:1,...me}],isOwner:false});
      if(path==="/api/workspaces/1"&&method==="GET")return denied?response({error:"Unavailable"},403):response({workspace,files});
      if(path==="/api/crypto/pubkey"&&method==="GET")return response({pubkey});
      if(path==="/api/presence")return response(method==="GET"?{presence:[{id:1,online:true,last_seen:0}]}:{ok:true});
      if(path==="/api/chat/overview"&&method==="POST")return response({gs:empty,gss:[{group_id:1,name:group.name,scope:group.scope,...empty}],dms:[]});
      if(path==="/api/chat"&&method==="GET")return response({messages:[{id:1,author:"Fixture User",email:me.email,body:"Synthetic chat message",created_at:1700000000,reactions:[]}],typing:[]});
      if(path==="/api/chat/typing"&&method==="POST")return response({ok:true});
      if(path==="/api/groups/1"&&method==="GET")return response({group,workspaces:[workspace],member_ids:[1]});
      if(path==="/api/groups/1/pins"&&method==="GET")return response({pins:[],limit:20,can_manage:true});
      if(path==="/api/groups/1/purpose"&&method==="GET")return response({group_id:1,org_id:1,scope:"org",purpose:"Synthetic team",can_manage:true});
      if(path==="/api/files/3/raw"&&method==="GET")return route.fulfill({contentType:"text/plain",body:docs[2].text});
      if(path==="/api/files/4/raw"&&method==="GET")return route.fulfill({contentType:"image/png",body:png});
      unexpected.push(method+" "+path);return response({error:"Unexpected synthetic request"},404);
    }
    if(method!=="GET"){unexpected.push(method+" "+path);return route.abort()}
    const file=path==="/"||path==="/alpha"?"index.html":path.slice(1),full=resolve(dist,file);
    if(!full.startsWith(dist+sep)||!existsSync(full)||!statSync(full).isFile()){unexpected.push("asset "+path);return route.abort()}
    if(file==="index.html")documentRequests++;
    if(failCss&&editorEntry.css?.includes(file)){
      failCss=false;cssFailed=true;
      return route.abort("failed");
    }
    if(file===editorEntry.file&&holdEditor){editorGateSeen=true;await waiting;}
    return route.fulfill({status:200,contentType:mime[extname(file)]||"application/octet-stream",
      headers:{"content-security-policy":csp},body:read(file)});
  });

  const noMonaco=()=>{
    assert.deepEqual([...requests].filter(p=>editorFiles.has(p)||workerPaths.includes(p)),[]);
    assert.deepEqual(workerUrls,[]);
    assert.deepEqual(sockets,[]);
  };
  const rail=name=>page.getByRole("navigation",{name:"Application"}).getByRole("button",{name,exact:true});
  const row=name=>page.getByRole("navigation",{name:"Files"}).getByText(name,{exact:true});
  const tab=name=>page.getByRole("button",{name,exact:true});
  const fileTab=name=>page.getByRole("group",{name:"Open editor tabs"}).getByRole("button",{name,exact:true});
  const visibleEditor=page.locator(".monaco-editor:visible");
  const waitEditorText=async text=>{
    await visibleEditor.first().waitFor();
    await page.waitForFunction(s=>[...document.querySelectorAll(".view-lines")].some(el=>el.textContent.replace(/\u00a0/g," ").includes(s)),text);
  };
  const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  const until=async(check,msg)=>{for(let i=0;i<150;i++){if(check())return;await delay(100);}throw Error(msg)};
  try{
    await page.goto(origin+"/alpha");
    await page.getByText("Synthetic chat message",{exact:true}).waitFor();
    noMonaco();
    await rail("Explorer").click();await row("code.ts").waitFor();
    await tab("Find a file").waitFor();noMonaco();
    if(failureScenario){
      const failure=page.getByRole("alert").filter({hasText:"Couldn’t load the text editor"});
      await row("code.ts").click();await failure.waitFor();
      assert.ok(cssFailed,"the actual editor CSS preload was not failed");
      assert.equal(await page.locator(".monaco-editor").count(),0);
      assert.equal(sockets.length,0);assert.equal(workerUrls.length,0);
      // A different live text selection must not bypass the rejected preload.
      await row("notes.md").click();await failure.waitFor();
      assert.equal(await page.locator(".monaco-editor").count(),0);
      assert.equal(sockets.length,0);assert.equal(workerUrls.length,0);
      assert.ok(!workerPaths.some(path=>requests.has(path)));
      assert.equal(documentRequests,1,"failed load must never auto-reload");
      assert.match(await failure.textContent(),/save any other open work/i);
      await Promise.all([page.waitForNavigation({waitUntil:"domcontentloaded"}),tab("Reload to retry").click()]);
      assert.equal(documentRequests,2);
      await page.getByText("Synthetic chat message",{exact:true}).waitFor();
      await rail("Explorer").click();await row("code.ts").click();
      await waitEditorText("fixtureValue");
      await until(()=>workerPaths.some(p=>requests.has(p)),"fresh navigation did not load same-origin worker");
      await until(()=>workerUrls.length>0,"fresh navigation did not create a real Monaco worker");
      assert.ok(sockets.some(v=>v.doc===1&&v.handshake));
      assert.deepEqual(unexpected,[]);assert.deepEqual(errors,[]);
      console.log("PASS actual CSS preload failure leaves no editor/socket/worker, another tab cannot bypass it, explicit user reload retries successfully after save warning.");
    }else{
    await page.keyboard.press("Control+,");await tab("Close settings").waitFor();noMonaco();
    await tab("Close settings").click();await tab("Find a file").waitFor();
    await row("large.txt").click();
    await page.getByRole("textbox",{name:/Read-only preview of large.txt/}).waitFor();
    noMonaco();
    await row("fixture.png").click();await page.getByRole("img",{name:"fixture.png",exact:true}).waitFor();
    noMonaco();
    // A real lazy module response is delayed. Closing its only text tab before
    // the import resolves must not mount an editor or create an OT socket.
    await row("code.ts").click();
    await page.getByText("Loading text editor…",{exact:true}).waitFor();
    await until(()=>editorGateSeen,"configured Monaco request did not start");
    await tab("Close code.ts").click();
    await page.getByRole("img",{name:"fixture.png",exact:true}).waitFor();
    holdEditor=false;releaseGate();
    await delay(1200);
    assert.equal(await page.locator(".monaco-editor").count(),0);
    assert.equal(sockets.length,0);assert.equal(workerUrls.length,0);
    // Explicitly open a valid live TypeScript document again. Use the genuine
    // editor and browser OT client with the synthetic encrypted History above.
    await row("code.ts").click();
    await waitEditorText("fixtureValue");
    assert.ok(sockets.some(v=>v.doc===1&&v.handshake));
    await until(()=>workerPaths.some(p=>requests.has(p)),"no same-origin Monaco worker script requested");
    await until(()=>workerUrls.length>0,"no actual Monaco worker created");
    for(const url of workerUrls)assert.ok(url.startsWith(origin+"/")||url.startsWith("blob:"+origin+"/"),url);
    await visibleEditor.first().evaluate(el=>{window.firstEditor=el});
    await row("notes.md").click();await waitEditorText("Fixture Markdown");
    assert.ok(await visibleEditor.first().evaluate(el=>el===window.firstEditor));
    await tab("Open preview tab").click();
    await page.getByRole("heading",{name:"Fixture Markdown"}).waitFor();
    assert.ok(await page.locator(".monaco-editor").first().evaluate(el=>el===window.firstEditor));
    assert.equal(await visibleEditor.count(),0);
    await tab("Close preview").click();await waitEditorText("Fixture Markdown");
    await page.keyboard.press("Control+,");await tab("Close settings").waitFor();
    assert.ok(await page.locator(".monaco-editor").first().evaluate(el=>el===window.firstEditor));
    await tab("Close settings").click();await waitEditorText("Fixture Markdown");
    // With a mounted editor, a binary tab still hides that same instance and
    // ends its document socket; switching back preserves the editor component.
    await fileTab("fixture.png").click();await page.getByRole("img",{name:"fixture.png",exact:true}).waitFor();
    assert.ok(await page.locator(".monaco-editor").first().evaluate(el=>el===window.firstEditor));
    assert.equal(await visibleEditor.count(),0);
    await until(()=>sockets.every(v=>v.closed),"hidden nontext tab still has an OT socket");
    await fileTab("code.ts").click();await waitEditorText("fixtureValue");
    assert.ok(await visibleEditor.first().evaluate(el=>el===window.firstEditor));
    await tab("Split editor right").click();
    await page.waitForFunction(()=>[...document.querySelectorAll(".monaco-editor")].filter(el=>el.getBoundingClientRect().width>0).length===2);
    // Definitive workspace denial prunes the tabs and closes both editors and
    // their sockets via the existing workspace access refresh path.
    denied=true;
    await page.getByText("Workspace files are no longer available.",{exact:true}).waitFor({timeout:30000});
    assert.equal(await visibleEditor.count(),0);
    await until(()=>sockets.every(v=>v.closed),"revoked document sockets did not close");
    assert.deepEqual(unexpected,[]);
    assert.deepEqual(errors,[]);
    console.log("PASS actual production Monaco lazy boundary, synthetic authorized chat/explorer/settings/binary/large text, delayed close, real encrypted history and same-origin worker, preview/Settings/nontext retention, split and access denial.",{
      eager:measure(ordinary),lazyEditor:measure(editorFiles),workers:workerPaths.filter(p=>requests.has(p)),actualWorkers:workerUrls.length,
    });
    }
  } catch(error) {
    console.error("Synthetic fixture diagnostics", {
      unexpected, errors, sockets, workers:workerUrls,
      visibleText:await page.locator(".view-lines").allTextContents(),
    });
    throw error;
  } finally {releaseGate();await context.close()}
}finally{await browser.close()}
