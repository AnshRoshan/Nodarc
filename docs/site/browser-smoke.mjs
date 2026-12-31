// Local/hosted browser QA; not part of the staged public showcase.
// Run with Node 24 and isolated Playwright 1.62.1 install + pinned browser.
// Only serves a disposable exact Pages artifact on loopback under /Nodarc/.
import assert from "node:assert/strict";
import { lstat, readFile, realpath } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";

const output = process.argv[2];
const deps = process.env.NODARC_DEMO_DEPS;
if (!deps || process.argv.length !== 3 || !output) throw new Error(
  "Usage: NODARC_DEMO_DEPS=<isolated npm prefix> node docs/site/browser-smoke.mjs <staged directory>"
);
const staged = await realpath(resolve(output));
const requirePinned = createRequire(join(resolve(deps), "node_modules", "nodarc-demo-test.cjs"));
assert.equal(requirePinned("playwright/package.json").version, "1.62.1");
const { chromium } = requirePinned("playwright");
const basePath = "/Nodarc/";
const mime = {
  html:"text/html; charset=utf-8", js:"text/javascript; charset=utf-8",
  css:"text/css; charset=utf-8", txt:"text/plain; charset=utf-8",
  svg:"image/svg+xml", png:"image/png",
};
const files = [
  "index.html", "style.css", "demo.html", "demo.css", "demo.js", "demo-state.js",
  "assets/favicon.svg", "assets/pwa-192.png", "INSTALL.txt", "DEPLOY.txt",
  "SECURITY.txt", "CONTRIBUTING.txt", "LICENSE.txt",
];
let browser, server;
try {
  const resources = new Map(await Promise.all(files.map(async path => {
    const file = join(staged,path);
    assert.ok((await lstat(file)).isFile() && await realpath(file)===file,"Staged regular file expected");
    return [basePath + path, {body:await readFile(file),type:mime[path.split(".").at(-1)]}];
  })));
  resources.set(basePath, resources.get(basePath+"index.html"));
  const network = [];
  server = createServer((req,res)=>{
    const entry = resources.get(req.url);
    network.push([req.method,req.url,Boolean(entry)]);
    if (req.method !== "GET" || !entry) { res.writeHead(404).end(); return; }
    res.writeHead(200,{"Content-Type":entry.type,"Cache-Control":"no-store","X-Content-Type-Options":"nosniff"}).end(entry.body);
  });
  await new Promise((ok,no)=>{server.once("error",no);server.listen(0,"127.0.0.1",ok)});
  const origin = "http://127.0.0.1:" + server.address().port;
  browser = await chromium.launch();
  assert.match(browser.version(),/\b151\.0\.7922\.34\b/,"Expected Chrome for Testing 151.0.7922.34");
  const rootUrl = origin + basePath;
  const shotDir = process.env.NODARC_DEMO_E2E_SCREENSHOTS; // optional existing PRIVATE directory
  const selectors = { rows:"#messages > [data-message-id]", more:".more", title:"#panel-title" };
  const near = (actual,expected)=>Math.abs(actual-expected)<=2;
  const show = async (locator)=>{await locator.waitFor({state:"visible"});return locator};
  const hide = async (locator)=>locator.waitFor({state:"hidden"});
  const focused = (locator)=>locator.evaluate(node=>document.activeElement===node);
  const view = async page => page.evaluate(()=>{
    const r = document.querySelector("#workspace").getBoundingClientRect();
    const b = document.querySelector("#exit-demo").getBoundingClientRect();
    const c = document.querySelector("#send").getBoundingClientRect();
    return {
      width:innerWidth,height:innerHeight,docWidth:document.documentElement.scrollWidth,
      docHeight:document.documentElement.scrollHeight, root:[r.x,r.y,r.width,r.height],
      exit:[b.left,b.right,b.top,b.bottom],send:[c.left,c.right,c.top,c.bottom],
      local:localStorage.length, session:sessionStorage.length, cookies:document.cookie,
      csp:window.__nodarcQaCsp,
    };
  });
  function viewportContract(v,width,height) {
    assert.ok(near(v.width,width) && near(v.height,height),"Actual layout viewport");
    assert.ok(v.docWidth<=width+1 && v.docHeight<=height+1,"Viewport does not page-scroll");
    assert.ok(near(v.root[0],0)&&near(v.root[1],0)&&near(v.root[2],width)&&near(v.root[3],height),"App fills viewport");
    for (const r of [v.exit,v.send])
      assert.ok(r[0]>=0&&r[1]<=width&&r[2]>=0&&r[3]<=height&&r[1]>r[0]&&r[3]>r[2],"Exit/send fully visible");
    assert.deepEqual([v.local,v.session,v.cookies,v.csp],[0,0,"",[]],"No stored state or CSP violation");
  }
  async function run(width,height,mobile) {
    const context=await browser.newContext({
      viewport:{width,height},deviceScaleFactor:1,isMobile:mobile,hasTouch:mobile,
      serviceWorkers:"block",acceptDownloads:false,
    });
    const blocked=[], errors=[];
    await context.addInitScript(()=>{
      window.__nodarcQaCsp=[];
      addEventListener("securitypolicyviolation",event=>window.__nodarcQaCsp.push(event.violatedDirective));
    });
    await context.route("**/*",r=>{
      const req=r.request(), url=new URL(req.url());
      if(url.origin===origin&&req.method()==="GET"&&resources.has(url.pathname)&&!url.search)
        return r.continue();
      blocked.push([req.method(),url.pathname]);return r.abort();
    });
    await context.routeWebSocket("**/*",socket=>{blocked.push(["WS",new URL(socket.url()).pathname]);socket.close()});
    const page=await context.newPage();
    page.setDefaultTimeout(7_500);
    page.on("pageerror",error=>errors.push(error.message));
    page.on("response",response=>{if(response.status()>=400)errors.push("HTTP "+response.status())});
    const click=async locator=>mobile?locator.tap():locator.click();
    const ask=(selector)=>page.locator(selector);
    try {
      const landing=await page.goto(rootUrl,{waitUntil:"domcontentloaded"});
      assert.equal(landing.status(),200);
      await click(await show(page.getByRole("link",{name:"Try interactive demo",exact:true})));
      await page.waitForURL(rootUrl+"demo.html");
      await show(page.getByRole("heading",{name:"Launch planning",exact:true}));
      viewportContract(await view(page),width,height);
      const exit=page.getByRole("link",{name:"Exit demo",exact:true});
      const composer=ask("#message"), send=ask("#send");
      const rows=ask(selectors.rows), first=rows.first(), firstMore=first.locator(selectors.more);
      assert.equal(await rows.count(),5,"Known initial launch fixture");
      await hide(ask("#action-sheet"));
      assert.equal(await page.getByRole("button",{name:/^(Reply|Pin message|Unpin message)$/}).count(),0,"No inline Reply or Pin controls");
      assert.equal(await page.getByRole("menuitem").count(),0,"No persistent action menu items");
      if (mobile) {
        await hide(ask(".sidebar"));
        await firstMore.scrollIntoViewIfNeeded();
        const button=await firstMore.boundingBox(), opacity=await firstMore.evaluate(n=>Number.parseFloat(getComputedStyle(n).opacity));
        assert.ok(button.width>=44&&button.height>=44&&opacity>0.5,"Touch More is discoverable without hover");
      } else {
        await show(ask(".sidebar"));
        await page.mouse.move(width-2,1);
        const idleOpacity=await firstMore.evaluate(n=>Number.parseFloat(getComputedStyle(n).opacity));
        assert.equal(idleOpacity,0,"Desktop More has no persistent chrome");
        await first.hover();
        await page.waitForFunction(()=>Number.parseFloat(getComputedStyle(document.querySelector("#messages .more")).opacity)>.95);
      }
      if (shotDir) await page.screenshot({path:join(resolve(shotDir),"nodarc-"+width+".png"),animations:"disabled"});
      if(mobile) await click(firstMore); else await firstMore.press("Enter");
      const actions=await show(page.getByRole("menu",{name:"Message actions",exact:true}));
      assert.ok(await focused(ask("#action-reply")),"Menu focuses Reply");
      assert.equal(await actions.getByRole("menuitem").count(),2,"Group menu exposes two actions");
      assert.equal(await actions.locator("h1,h2,h3,h4,[data-close],#action-preview").count(),0,
        "No title, duplicated message preview, or close-button chrome");
      const d=await actions.boundingBox(), anchor=await firstMore.boundingBox();
      assert.ok(d.x>=-1&&d.y>=-1&&d.x+d.width<=width+1&&d.y+d.height<=height+1,"Context menu in viewport");
      assert.ok(d.width<=180&&d.height<=(mobile?112:110),"Two-row context menu stays compact");
      const dx=Math.max(0,d.x-anchor.x-anchor.width,anchor.x-d.x-d.width);
      const dy=Math.max(0,d.y-anchor.y-anchor.height,anchor.y-d.y-d.height);
      assert.ok(dx<=20&&dy<=20,"Context menu stays by its message trigger");
      if(mobile) {
        for (const item of await actions.getByRole("menuitem").all()) {
          const box=await item.boundingBox();
          assert.ok(box.width>=44&&box.height>=44,"Touch menu rows at least 44px");
        }
      }
      await page.keyboard.press("ArrowDown");
      assert.ok(await focused(ask("#action-pin")),"Down moves to Pin");
      await page.keyboard.press("ArrowUp");
      assert.ok(await focused(ask("#action-reply")),"Up restores Reply");
      await page.keyboard.press("Escape");
      await hide(actions);
      assert.ok(await focused(firstMore),"Escape restores origin focus");
      if(mobile) await click(firstMore);
      else await first.locator(".bubble").click({button:"right"});
      await show(actions);
      // Use the empty viewport edge, never another interactive control.
      if(mobile) await page.touchscreen.tap(2,2);
      else await page.mouse.click(2,2);
      await hide(actions);
      assert.ok(await focused(firstMore),"Outside dismissal restores origin focus");

      const draft="Plain <b>fictional</b> QA reply";
      await composer.fill(draft);
      await click(ask("#toggle-search"));
      await ask("#search").fill("launch brief");
      const inlineFile=rows.locator(".room-file");
      assert.equal(await inlineFile.count(),1,"Known file link in matching message");
      await click(inlineFile);
      await show(ask("#brief-view"));
      const fileBack=await show(page.getByRole("button",{name:"Back to conversation",exact:true}));
      const backBox=await fileBack.boundingBox();
      assert.ok(backBox.x>=0&&backBox.y>=0&&backBox.x+backBox.width<=width&&backBox.y+backBox.height<=height,
        "File Back is immediately visible on this viewport");
      await click(fileBack);
      await show(page.getByRole("heading",{name:"Launch planning",exact:true}));
      assert.equal(await composer.inputValue(),draft,"Inline file Back preserves chat draft");
      await show(ask("#search-line"));
      assert.equal(await ask("#search").inputValue(),"launch brief","Inline Back preserves conversation search");
      assert.ok(await focused(inlineFile),"File Back restores originating message attachment focus");
      await page.keyboard.press("Escape");
      await hide(ask("#search-line"));
      assert.equal(await rows.count(),5);
      await click(firstMore);
      await click(ask("#action-reply"));
      await show(ask("#reply-strip"));
      assert.match(await ask("#reply-author").textContent(),/Mira/);
      assert.ok(await focused(composer));
      await click(ask("#cancel-reply"));
      await hide(ask("#reply-strip"));
      assert.equal(await composer.inputValue(),draft,"Cancel reply preserves draft");
      await click(firstMore); await click(ask("#action-reply"));
      await click(send);
      const newRow=rows.last();
      assert.equal(await newRow.locator(".message-body").textContent(),draft);
      assert.equal(await newRow.locator(".message-body b").count(),0,"Fictional input rendered as literal text");
      assert.match(await newRow.locator(".quote").textContent(),/The launch brief is ready/);
      await hide(ask("#reply-strip"));
      await click(newRow.locator(".more"));
      await click(page.getByRole("menuitem",{name:"Pin message",exact:true}));
      assert.equal(await ask("#announcement").textContent(),"Message pinned.");
      await click(ask("#pin-bar"));
      const details=await show(page.getByRole("dialog",{name:"Workspace details",exact:true}));
      assert.ok((await details.locator("#pins").textContent()).includes(draft));
      await click(details.locator("#pins button").filter({hasText:draft}));
      await hide(details);
      assert.ok(await focused(newRow),"Pinned message jumps to correct row");
      await click(newRow.locator(".more"));
      await click(page.getByRole("menuitem",{name:"Unpin message",exact:true}));
      assert.equal(await ask("#announcement").textContent(),"Message unpinned.");
      await click(ask("#toggle-search"));
      await ask("#search").fill("handoff");
      assert.equal(await rows.count(),1);
      await page.keyboard.press("Escape");
      await hide(ask("#search-line"));
      assert.equal(await rows.count(),6);
      if(mobile) {
        await click(ask("#toggle-search"));
        await click(ask("#back-list"));
        await show(ask(".sidebar")); await hide(ask(".panel"));
        await page.keyboard.press("Escape");
        assert.ok(await focused(exit),"Escape from compact list never focuses hidden room controls");
      }
      await click(ask("[data-route=mira]"));
      await show(page.getByRole("heading",{name:"Mira Chen",exact:true}));
      assert.equal(await rows.filter({hasText:draft}).count(),0,"Group reply does not spill into DM");
      await hide(ask("#pin-bar"));
      await click(rows.first().locator(".more"));
      await show(actions);
      await hide(ask("#action-pin"));
      assert.equal(await actions.getByRole("menuitem").count(),1,"Direct-message menu has Reply only");
      await page.keyboard.press("Escape");
      await hide(actions);
      const dmDraft="DM draft retained through Files navigation";
      await composer.fill(dmDraft);
      if(mobile) await click(ask("#back-list"));
      await click(ask("[data-section=files]"));
      if(mobile) await click(ask("[data-route=brief]"));
      await show(ask("#brief-view"));
      const fileDraft="# Fictional browser QA note";
      await ask("#document").fill(fileDraft);
      await click(ask("#save-document"));
      assert.match(await ask("#doc-status").textContent(),/saved in this tab/);
      if(mobile) {
        await click(await show(page.getByRole("button",{name:"Back to files",exact:true})));
        await show(ask("#files-nav")); await hide(ask(".panel"));
        assert.ok(await focused(ask("[data-route=brief]")),"File Back restores list selection focus");
        await click(ask("[data-route=brief]"));
      } else {
        await click(await show(page.getByRole("button",{name:"Back to conversation",exact:true})));
        await show(page.getByRole("heading",{name:"Mira Chen",exact:true}));
        assert.equal(await composer.inputValue(),dmDraft,"Desktop Files Back restores prior DM draft");
        await click(ask("[data-section=files]"));
      }
      await show(ask("#brief-view"));
      assert.equal(await ask("#document").inputValue(),fileDraft,"Saved sample file survives Back");
      if(mobile) await click(await show(page.getByRole("button",{name:"Back to files",exact:true})));
      await click(ask("[data-route=board]"));
      await show(ask("#board-view"));
      await ask("#board-note").fill("Fictional QA board note");
      await click(ask("#add-note"));
      const note=ask("#board .note").filter({hasText:"Fictional QA board note"});
      await show(note);
      await click(note.getByRole("button",{name:/Remove note:/}));
      await hide(note);
      if(mobile) {
        await click(await show(page.getByRole("button",{name:"Back to files",exact:true})));
        assert.ok(await focused(ask("[data-route=board]")),"Board Back restores file list selection");
        await click(ask("[data-section=chat]"));
        await click(ask("[data-route=mira]"));
      } else {
        await click(await show(page.getByRole("button",{name:"Back to conversation",exact:true})));
      }
      await show(page.getByRole("heading",{name:"Mira Chen",exact:true}));
      assert.equal(await composer.inputValue(),dmDraft,"Files navigation returns to exact prior conversation and draft");
      await click(ask("#details")); await click(ask("#reset"));
      await hide(details);
      await show(page.getByRole("heading",{name:"Launch planning",exact:true}));
      assert.equal(await rows.count(),5);
      assert.equal(await rows.filter({hasText:draft}).count(),0);
      viewportContract(await view(page),width,height);
      await click(exit);
      await page.waitForURL(rootUrl+"index.html");
      await show(page.getByRole("link",{name:"Try interactive demo",exact:true}));
      assert.deepEqual(blocked,[],"No external, mutation, or WebSocket requests");
      assert.deepEqual(errors,[],"No JS or page resource errors");
      console.log("PASS Nodarc browser QA",width+"x"+height,mobile?"touch emulation":"desktop");
    } finally { await context.close(); }
  }
  await run(1440,900,false);
  await run(390,844,true);
  await run(320,640,true);
  assert.ok(network.length>0&&network.every(([method,,allowed])=>method==="GET"&&allowed));
  console.log("PASS staged /Nodarc/: only allowlisted loopback GET requests.");
} finally {
  await browser?.close();
  if(server?.listening) await new Promise(resolve=>server.close(resolve));
}
