// Mounted opening-context navigation acceptance; no backend, credentials, or real data.
// NODE_PATH=<esbuild, React app dependencies, Playwright> \
// CORTEX_TEST_CHROMIUM=<pinned Chromium, optional> node scripts/chat-opening-anchor-browser.mjs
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
  absWorkingDir: root, entryPoints: ["tests/fixtures/chat-opening-anchor.jsx"], bundle: true, write: false,
  jsx: "automatic", target: "es2022", nodePaths: [dirname(dirname(require.resolve("react/package.json")))],
  define: { "process.env.NODE_ENV": '"production"', "import.meta.env.BASE_URL": '"/"' }, plugins: [{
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
const chat = page => page.getByRole("navigation",{name:"Conversations",exact:true});
const files = page => page.getByRole("navigation",{name:"Files",exact:true});
const file = (page, slug) => files(page).getByText(slug+".txt",{exact:true});
const groupInput = page => page.getByPlaceholder("Message the group…",{exact:true});
const dmInput = page => page.getByPlaceholder("Message Peer Example…",{exact:true});
async function press(locator,key="Enter"){await locator.focus();await locator.press(key);}
async function assertReady(page,input,value="") {
  await input.waitFor();
  await page.waitForFunction(([placeholder,value])=>{
    const el=[...document.querySelectorAll("textarea")].find(e=>e.placeholder===placeholder);
    return !!el && !el.disabled && el.value===value;
  },[await input.getAttribute("placeholder"),value]);
}
async function browserPage(width) {
  const context=await browser.newContext({viewport:{width,height:860},serviceWorkers:"block"});
  const page=await context.newPage(); page.setDefaultTimeout(30000);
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
async function selectChat(page,kind,name) {
  const back=page.getByRole("button",{name:"Back to conversations",exact:true});
  if(await back.isVisible())await press(back);
  await chat(page).waitFor();
  await chat(page).getByRole("button",{name:kind==="group"?"Groups":"People",exact:true}).click();
  await chat(page).getByRole("button",{name}).click();
  await assertReady(page,kind==="group"?groupInput(page):dmInput(page));
}
try {
  for(const width of [390,1280]){
    const {context,page,errors,attempted}=await browserPage(width);
    try{
      page.setDefaultTimeout(30000);
      // The already accepted overview is visible before opening the chat.
      await page.waitForFunction(()=>[...document.querySelectorAll('button[aria-label="Notifications"]')].some(b=>
        b.getAttribute("aria-describedby")?.split(/\s+/).some(id=>/\b[1-9]\d* unread messages/.test(document.getElementById(id)?.textContent??""))));
      assert.equal(await page.evaluate(()=>window.qaFixture.read()["g:10"]),1000);
      await press(page.getByRole("button",{name:"Chat",exact:true}));
      await selectChat(page,"group",/North space/);
      const separator=page.getByRole("separator",{name:"New when opened in loaded messages",exact:true});
      const jump=page.getByRole("button",{name:"Jump to first new message in loaded messages",exact:true});
      const latest=page.getByRole("button",{name:"Jump to latest message",exact:true});
      const row=id=>page.locator(`[data-chat-row="${id}"]`);
      const history=()=>page.evaluate(()=>window.qaFixture.reads.filter(x=>x[1].startsWith("/api/chat-history/")));
      async function anchor(id){
        await jump.waitFor();await separator.waitFor({state:"attached"});
        assert.equal(await separator.count(),1);
        assert.equal(await separator.evaluate(el=>el.nextElementSibling?.getAttribute("data-chat-row")),String(id));
      }
      await anchor(1002); // #1001 belongs to the current user, not unread mail.
      // Normal tail visibility advances the original marker BEFORE using the
      // new navigation action; the opening label is not a live unread count.
      await page.waitForFunction(()=>window.qaFixture.read()["g:10"]===1050);
      await anchor(1002);
      assert.deepEqual(await history(),[]);
      assert.ok(await jump.evaluate(el=>el.getBoundingClientRect().right<=window.innerWidth+1));
      await press(jump);
      await page.waitForFunction(()=>document.activeElement?.getAttribute("data-chat-row")==="1002");
      assert.deepEqual(await history(),[]);
      assert.equal(await page.evaluate(()=>window.qaFixture.read()["g:10"]),1050);
      await latest.waitFor();await press(latest); // existing jump remains available.
      await row(1050).waitFor();

      // A real older-page prepend retains the original selected ID, never
      // reclassifying newly inserted preceding rows or reading their IDs.
      const older=page.getByRole("button",{name:"Load older messages",exact:true});
      await older.scrollIntoViewIfNeeded();
      const before=await row(751).evaluate(el=>el.getBoundingClientRect().top);
      await older.click();await row(701).waitFor({state:"attached"});
      await page.waitForFunction(before=>Math.abs(document.querySelector('[data-chat-row="751"]').getBoundingClientRect().top-before)<5,before);
      await anchor(1002);
      assert.deepEqual(await history(),[["GET","/api/chat-history/groups/10","?limit=50&before_id=751"]]);
      assert.equal(await page.evaluate(()=>window.qaFixture.read()["g:10"]),1050);

      // An accepted live read deleting the anchor clears it for this visit;
      // a later synthetic reappearance cannot recapture the old boundary.
      await page.evaluate(()=>{window.qaFixture.removeAnchor(true);window.qaFixture.poll()});
      await row(1002).waitFor({state:"detached"});await jump.waitFor({state:"detached"});
      assert.equal(await separator.count(),0);
      await page.evaluate(()=>{window.qaFixture.removeAnchor(false);window.qaFixture.poll()});
      await row(1002).waitFor({state:"attached"});assert.equal(await jump.count(),0);

      // Unknown initial marker (normal overview seeding) and a stale
      // summary tail cannot produce an opening marker or guessed target.
      await selectChat(page,"group",/South space/);
      assert.equal(await page.evaluate(()=>window.qaFixture.read()["g:20"]),2010);
      assert.equal(await jump.count(),0);assert.equal(await separator.count(),0);
      await selectChat(page,"group",/Entire Test Organization/);
      await row(3009).waitFor({state:"attached"});
      assert.equal(await jump.count(),0);assert.equal(await separator.count(),0);

      // Exact DM scope with its own marker, then reopening after read-through
      // must not carry the previous session's in-memory anchor.
      await selectChat(page,"dm",/Peer Example/);await anchor(3001);
      await page.waitForFunction(()=>window.qaFixture.read()["dm:2"]===3005);
      await press(jump);await page.waitForFunction(()=>document.activeElement?.getAttribute("data-chat-row")==="3001");
      await selectChat(page,"group",/South space/);assert.equal(await jump.count(),0);
      await selectChat(page,"dm",/Peer Example/);assert.equal(await jump.count(),0);
      assert.equal(await separator.count(),0);
      assert.deepEqual(await history(),[["GET","/api/chat-history/groups/10","?limit=50&before_id=751"]]);
      assert.equal(await page.evaluate(()=>Object.keys(localStorage).some(k=>/opening.*anchor|new.*when.*opened/i.test(k))),false);
      assert.deepEqual(errors,[]);assert.deepEqual(attempted.filter(u=>!u.startsWith(origin+"/")),[]);
      assert.deepEqual(await page.evaluate(()=>window.qaFixture.sends),[]);
      progress(width+"px actual current-scope opening anchor, unchanged tail read, keyboard jump/latest, prepend/removal/session isolation");
    }finally{await context.close();}
  }
}finally{await browser.close();}
