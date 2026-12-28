// Manual mounted navigation acceptance; no backend, credentials, or real data.
// NODE_PATH=<esbuild, React app dependencies, Playwright> \
// CORTEX_TEST_CHROMIUM=<pinned Chromium, optional> node scripts/workspace-navigation-browser.mjs
// Mounts the actual WorkspaceApp, ChatView, Explorer list, and switches. Only
// heavyweight editor and encrypted chat transport are replaced by local fixtures.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const { build } = require("esbuild"), { chromium } = require("playwright");
const result = await build({
  absWorkingDir: root, entryPoints: ["tests/fixtures/workspace-navigation.jsx"], bundle: true, write: false,
  jsx: "automatic", target: "es2022", nodePaths: [dirname(dirname(require.resolve("react/package.json")))],
  define: { "process.env.NODE_ENV": '"production"' }, plugins: [{
    name: "unused-heavy-editor-and-chat-transport-fixture", setup(b) {
      b.onResolve({filter:/^\.\/(EditorPane|editorThemes|crypto)$/}, a => ({path:a.path,namespace:"qa"}));
      b.onLoad({filter:/.*/,namespace:"qa"}, ({path}) => ({
        contents: path === "./crypto" ? `export class FetchError extends Error {
          constructor(message,status) { super(message); this.status=status; }
        }
        export async function encFetch(path, init={}) {
          const r=await fetch(path,{...init,body:init.body && JSON.stringify(init.body)});
          if(!r.ok) throw new FetchError("Synthetic route failure",r.status);
          return r.json();
        }
        export async function getSession() { throw new Error("Unused fixture socket"); }
        export function resetSession() {}
        export async function wsSeal() { throw new Error("Unused fixture socket"); }
        export async function wsOpen() { throw new Error("Unused fixture socket"); }`
        : path === "./editorThemes" ? 'export const EDITOR_THEMES=[], SWATCHES={}, useEditorThemeId=()=>["default"], registerThemes=()=>{}, resolveMonacoTheme=()=>"vs"'
        : 'export default function UnusedEditorPane(){return null}'
      }));
    }
  }],
});
const browser=await chromium.launch({ headless:true,
  ...(process.env.CORTEX_TEST_CHROMIUM ? { executablePath:process.env.CORTEX_TEST_CHROMIUM } : {}) });
const origin = "https://navigation.example.invalid";
const start = origin + "/north-quarterly-plan";
const progress = s => console.log("PASS " + s);
const counts = async(page,p,q="") => page.evaluate(([p,q])=>window.qaFixture.reads.filter(([method, pathname, search])=>method==="GET" && pathname===p && search===q).length,[p,q]);
const absent = async(l, message) => assert.equal(await l.count(),0,message);
const chat = page => page.getByRole("navigation",{name:"Conversations",exact:true});
const files = page => page.getByRole("navigation",{name:"Files",exact:true});
const file = (page, slug) => files(page).getByText(slug+".txt",{exact:true});
const groupInput = page => page.getByPlaceholder("Message the group…",{exact:true});
const dmInput = page => page.getByPlaceholder("Message Peer Example…",{exact:true});
const switchSpace = page => page.getByRole("button",{name:"Switch space",exact:true});
const switchProject = page => page.getByRole("button",{name:"Switch project",exact:true});
async function press(locator,key="Enter"){await locator.focus();await locator.press(key);}
async function project(page,name) {
  await press(switchProject(page));
  const pop=page.getByLabel(/^Choose a project$/);
  await pop.getByText(name,{exact:true}).click();
}
async function space(page,name) {
  await press(switchSpace(page));
  const pop=page.getByLabel(/^Choose a space$/);
  await pop.getByText(name,{exact:true}).click();
}
async function assertReady(page,input,value="") {
  await input.waitFor();
  await page.waitForFunction(([placeholder,value])=>{
    const el=[...document.querySelectorAll("textarea")].find(e=>e.placeholder===placeholder);
    return !!el && !el.disabled && el.value===value;
  },[await input.getAttribute("placeholder"),value]);
}
async function pressKeys(input, text) {
  await input.focus();
  await input.pressSequentially(text);
  assert.equal(await input.inputValue(),text);
}
async function browserPage(width) {
  const context=await browser.newContext({viewport:{width,height:860},serviceWorkers:"block"});
  const page=await context.newPage(); page.setDefaultTimeout(7500);
  const errors=[], attempted=[];
  page.on("pageerror",e=>errors.push(e.message));
  await page.route("**/*",route=>{
    if(route.request().isNavigationRequest() && route.request().url()===start)
      return route.fulfill({contentType:"text/html",body:'<!doctype html><div id="root"></div>'});
    attempted.push(route.request().url());return route.abort();
  });
  await page.routeWebSocket("**/*",ws=>ws.close());
  await page.goto(start);
  await page.addScriptTag({content:result.outputFiles[0].text});
  await file(page,"north-quarterly-plan").waitFor();
  return {context,page,errors,attempted};
}
async function noLeaks(page,errors,attempted) {
  assert.deepEqual(errors,[],"uncaught browser errors");
  assert.deepEqual(attempted.filter(u=>!u.startsWith(origin+"/")),[],"fixture attempted unexpected external HTTP");
  assert.deepEqual(await page.evaluate(()=>window.qaFixture.sends),[],"navigation sent a message");
  assert.equal(await page.evaluate(()=>JSON.stringify(localStorage).includes("Private fixture draft")),false,"private draft reached persistent storage");
}
try {
  const {context,page,errors,attempted}=await browserPage(1240);
  await press(page.getByRole("button",{name:"Chat",exact:true}));
  await chat(page).waitFor();
  await absent(switchProject(page),"Chat still exposes a project switcher");
  await absent(page.getByRole("button",{name:/^Switch workspace/}),"old workspace switch remains visible in Chat");
  await chat(page).getByRole("button",{name:/Peer Example/}).click();
  await page.getByText("Peer fixture message",{exact:true}).waitFor();
  await assertReady(page,dmInput(page));
  assert.equal(new URL(page.url()).pathname,"/north-quarterly-plan");
  progress("DM selection stays in Chat without changing the working project");
  await chat(page).getByRole("button",{name:"Groups",exact:true}).click();
  await chat(page).getByRole("button",{name:/South space/}).click();
  await page.getByText("Group fixture message 20",{exact:true}).waitFor();
  await assertReady(page,groupInput(page));
  await pressKeys(groupInput(page),"Private fixture draft south");
  assert.equal(await counts(page,"/api/workspaces/201"),0);
  assert.equal(new URL(page.url()).pathname,"/north-quarterly-plan");
  await space(page,"Entire Test Organization");
  await page.getByText("Group fixture message 30",{exact:true}).waitFor();
  await assertReady(page,groupInput(page));
  assert.equal(await counts(page,"/api/workspaces/301"),0);
  await chat(page).getByRole("button",{name:"People",exact:true}).click();
  await chat(page).getByRole("button",{name:/Peer Example/}).click();
  await assertReady(page,dmInput(page));
  await space(page,"South space");
  await assertReady(page,groupInput(page),"Private fixture draft south");
  progress("space picker reaches organization-wide chat and does not filter away DMs; drafts stay conversation-scoped");
  await page.evaluate(()=>{window.qaFixture.setHold(20);window.qaFixture.poll();});
  await page.waitForFunction(()=>window.qaFixture.held.length===1);
  await space(page,"North space");
  await page.getByText("Group fixture message 10",{exact:true}).waitFor();
  await assertReady(page,groupInput(page));
  await page.evaluate(()=>window.qaFixture.settle(0));
  await page.evaluate(()=>new Promise(requestAnimationFrame));
  await absent(page.getByText("Late stale Group fixture message 20",{exact:true}),"stale prior chat response appeared");
  await assertReady(page,groupInput(page));
  await space(page,"South space");
  await assertReady(page,groupInput(page),"Private fixture draft south");
  await page.evaluate(()=>{window.qaFixture.setDenied(20,true);window.qaFixture.poll();});
  await page.getByText(/no longer.*access|access.*unavailable|conversation.*unavailable/i).first().waitFor();
  await absent(groupInput(page),"composer survived a scoped denial");
  await page.evaluate(()=>window.qaFixture.setDenied(20,false));
  await space(page,"North space");await assertReady(page,groupInput(page));
  await space(page,"South space");await assertReady(page,groupInput(page));
  progress("late inactive reads and revoked drafts do not leak into an active conversation");
  await press(page.getByRole("button",{name:"Explorer",exact:true}));
  await file(page,"north-quarterly-plan").waitFor();
  await press(switchProject(page));
  let pop=page.getByLabel(/^Choose a project$/);
  await pop.getByText("North Research",{exact:true}).waitFor();
  await absent(pop.getByText("South Research",{exact:true}),"project list was scoped to last chat instead of current project");
  await page.keyboard.press("Escape");
  await space(page,"South space");
  await file(page,"south-quarterly-plan").waitFor();
  assert.equal(new URL(page.url()).pathname,"/south-quarterly-plan");
  await project(page,"South Research");
  await file(page,"south-research").waitFor();
  await project(page,"Quarterly Plan");
  await file(page,"south-quarterly-plan").waitFor();
  await absent(file(page,"north-quarterly-plan"),"same name selected wrong space's project");
  assert.ok(await counts(page,"/api/workspaces/201")>=1);
  assert.equal(new URL(page.url()).pathname,"/south-quarterly-plan");
  progress("Explorer retains its space across Chat; explicit switches identify same-named projects by real workspace IDs");
  await noLeaks(page,errors,attempted);await context.close();

  // Even the first implicitly opened room remains stable once Chat is used.
  const f=await browserPage(1240);const first=f.page;
  await press(first.getByRole("button",{name:"Chat",exact:true}));
  await first.getByText("Group fixture message 10",{exact:true}).waitFor();
  await press(first.getByRole("button",{name:"Explorer",exact:true}));
  await file(first,"north-quarterly-plan").waitFor();
  await space(first,"South space");await file(first,"south-quarterly-plan").waitFor();
  await press(first.getByRole("button",{name:"Chat",exact:true}));
  await first.getByText("Group fixture message 10",{exact:true}).waitFor();
  assert.equal(new URL(first.url()).pathname,"/south-quarterly-plan");
  progress("the first visited conversation stays selected when Explorer changes space");
  await noLeaks(first,f.errors,f.attempted);await f.context.close();

  const m=await browserPage(390);const mobile=m.page;
  await press(mobile.getByRole("button",{name:"Chat",exact:true}));
  await chat(mobile).waitFor();
  await absent(switchProject(mobile),"compact Chat exposes project selector");
  const mobilePeer=chat(mobile).getByRole("button",{name:/Peer Example/});
  await press(mobilePeer);
  await mobile.getByText("Peer fixture message",{exact:true}).waitFor();
  await assertReady(mobile,dmInput(mobile));
  const back=mobile.getByRole("button",{name:"Back to conversations",exact:true});
  assert.ok(await back.evaluate(el=>document.activeElement===el),"back control did not receive focus");
  await back.press("Enter");
  await chat(mobile).waitFor();
  assert.ok(await chat(mobile).evaluate(el=>document.activeElement===el),"conversation list did not receive focus");
  await press(switchSpace(mobile));
  const dialog=mobile.getByLabel(/^Choose a space$/);
  const search=dialog.getByRole("searchbox",{name:"Filter spaces"});
  await search.waitFor();
  await mobile.waitForFunction(()=>document.activeElement?.getAttribute("aria-label")==="Filter spaces");
  await search.press("Escape");
  await dialog.waitFor({state:"hidden"});
  assert.ok(await switchSpace(mobile).evaluate(el=>document.activeElement===el),"Escape did not restore focus to visible Space trigger");
  await switchSpace(mobile).press("Enter");await search.waitFor();
  await search.pressSequentially("South");
  const option=dialog.getByRole("button",{name:/^South space \d+ members/});
  await option.waitFor();
  await search.press("Tab");
  assert.ok(await option.evaluate(el=>document.activeElement===el),"keyboard did not reach filtered Space row");
  await option.press("Enter");
  await mobile.getByText("Group fixture message 20",{exact:true}).waitFor();
  assert.ok(await back.evaluate(el=>document.activeElement===el),"Back lost focus after keyboard Space selection");
  assert.equal(new URL(mobile.url()).pathname,"/north-quarterly-plan");
  await press(back);
  await chat(mobile).getByRole("button",{name:/Peer Example/}).waitFor();
  progress("compact Chat keyboard selection, detail/back focus, and space changes keep DM discoverability");
  await noLeaks(mobile,m.errors,m.attempted);await m.context.close();
} finally {await browser.close();}
